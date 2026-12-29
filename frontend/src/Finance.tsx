import { lazy, Suspense, useEffect, useState } from 'react'
import { ArrowUpRight, Download, Snowflake } from 'lucide-react'
import { amount, clock, dateTime, merchants, metrics, money, requestLink, short, unpaid } from './model.mts'
import type { Merchant } from './model.mts'
import { payable } from './demo.mts'
import { Badge, Button, CopyButton, Details, download, Empty, gateNames, Info, Modal, Provider } from './ui.tsx'
import type { Connected, Platform } from './usePlatform.tsx'

const WalletPanel = lazy(() => import('./WalletPanel.tsx'))

export function WalletActions({ app }: { app: Platform }) {
  const m = app.manifest
  if (!m || ['fixture-v1', 'demo-local'].includes(m.runId.toLowerCase())) return null
  if (m.chainId !== '31337' || !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname))
    return <Info>钱包操作仅限本机页面和 31337 测试链。</Info>
  return <Suspense fallback={<Info>正在加载钱包连接组件…</Info>}>
    <WalletPanel key={m.runId + m.vault + m.user} app={app} manifest={m}/>
  </Suspense>
}

function useDeadline(app: Connected) {
  const { account } = app.ledger
  const [now, setNow] = useState(Date.now)
  const end = Number(account.deadline) * 1000
  useEffect(() => {
    if (account.phase !== 'FROZEN' || app.live) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [account, app.live])
  return { end, expired: Math.max(now + app.ledger.offset, clock(app.ledger)) >= end }
}

export function Settlements({ app }: { app: Connected }) {
  const { ledger, live } = app
  const { account: a, manifest, transfers, calls } = ledger
  const [selected, setSelected] = useState<Merchant>()
  const { expired } = useDeadline(app)
  const canPay = a.phase === 'ACTIVE' || (a.phase === 'FROZEN' && !expired)
  return <>
    <h1>结算中心</h1>
    {live && <Info>金额来自网关账户。票据由服务商保管，兑付需由服务商钱包在合约上执行，完成后可刷新查看水位。</Info>}
    <div className="pair">
      {merchants.map(p => {
        const address = manifest[`provider${p}`]
        const ticket = calls.find(row => row.state === 'CONFIRMED' && row.provider === p)
        const delta = unpaid(a, p)
        return <section className="card section stack" key={p}>
          <div className="between row"><Provider id={p}/><span className="muted">{short(address)}<CopyButton value={address}/></span></div>
          <div className="preview">待结算<strong>{a.phase === 'CLOSED' ? '—' : amount(delta)} <span>Token</span></strong></div>
          <Details fields={[
            ['已登记累计', amount(a[`registered${p}`])], ['已结水位', amount(a[`settled${p}`])],
            ...live ? [] : [['最新已收票号', ticket?.nonce ?? '—'], ['可兑付差额', amount(canPay ? payable(ledger, p) : 0n)]] as [string, string][],
          ]}/>
          <a href={'#records?provider=' + p} className="link">查看服务商 {p} 的调用记录<ArrowUpRight size={15}/></a>
          {!live && <Button kind="primary" disabled={!canPay || payable(ledger, p) <= 0n}
            onClick={() => setSelected(p)}>结算差额<ArrowUpRight/></Button>}
        </section>
      })}
    </div>
    {!live && <section className="card data-card">
      <div className="data-head"><h2>结算记录</h2></div>
      {!transfers.length ? <Empty>本轮暂无结算</Empty> :
        <div className="table-wrap transfers"><table><thead><tr><th>结算时间</th><th>服务商</th><th>实收差额 (Token)</th><th>状态</th></tr></thead>
          <tbody>{transfers.map((t, i) => <tr key={i}>
            <td>{dateTime(t.at, true)}</td><td><Provider id={t.provider}/></td>
            <td className="strong">{amount(t.amount)}</td><td><Badge text="已完成"/></td>
          </tr>)}</tbody>
        </table></div>}
    </section>}
    {selected && <Modal title="确认差额结算" onClose={() => setSelected(undefined)}>
      <p>模拟服务商 {selected} 提交最新已收票，从金库领取 {amount(payable(ledger, selected))} Token。本次结算不会重复扣减可用额度。</p>
      <div className="row end"><Button onClick={() => setSelected(undefined)}>取消</Button>
        <Button kind="primary" onClick={() => {
          if (app.act({ type: 'settle', provider: selected }, '已按最新票据差额结算')) setSelected(undefined)
        }}>确认结算</Button></div>
    </Modal>}
  </>
}

export function Vault({ app }: { app: Connected }) {
  const { live, ledger, act, busy } = app
  const { account: a, preparation, manifest } = ledger
  const { end, expired } = useDeadline(app)
  const [choice, setChoice] = useState<'freeze' | 'prepare' | 'close' | 'withdraw' | 'open'>()
  const [deposit, setDeposit] = useState('100.00')
  const { pending } = metrics(a)
  const descriptions = {
    prepare: ['准备关账', '关账后本轮无法恢复新单。请先核对未决请求，之后可完成双方清退或转入单方冻结。'],
    close: ['协同清退', `模拟向两家服务商支付剩余 ${amount(pending)} Token，并向主钱包退回 ${amount(BigInt(a.balance) - (pending ?? 0n))} Token。`],
    freeze: ['冻结金库', '冻结将停止签票和新增登记。服务商在 24 小时挑战窗口内仍可兑付已收票，到期才能提取余额。'],
    withdraw: ['提取余款', `挑战窗口已结束。模拟向主钱包退回 ${amount(a.balance)} Token，本轮即告结束。`],
    open: ['重新开通', '新一轮独立记账。本地演示只保留当前轮次的记录，重新开通前可导出上一轮调用记录。'],
  }
  async function confirm() {
    if (!choice) return
    try {
      const ok = live ? choice === 'prepare' && await app.send({ type: 'prepare' })
        : act(choice === 'open' ? { type: 'open', balance: money(deposit) } : { type: choice }, descriptions[choice][0] + '成功')
      if (ok) setChoice(undefined)
    } catch (err) { if (err instanceof Error) app.notify(err.message, true) }
  }
  return <>
    <h1>金库管理</h1>
    {live && <Info>{manifest.runId === 'fixture-v1' ? '样例部署只用于回放，不连接钱包或发送交易。'
      : '网关负责核对账目和准备关账。主钱包交易由你逐笔确认，商家签名和协同清退在页面外完成。'}</Info>}
    <div className="columns">
      <section className="card section stack">
        <div className="row between"><h2>金库账户</h2><Badge text={gateNames[a.gate]}/></div>
        <div className="preview">链上余额<strong>{amount(a.balance)} <span>Token</span></strong></div>
        <Details fields={[
          ['阶段', { ACTIVE: '活跃', EMPTY: '未开通', FROZEN: '已冻结', CLOSED: '已清退' }[a.phase]],
          ['当前轮次', a.epoch], ['在途预留', amount(a.reserved)], ['可用额度', amount(a.available)],
          ['区块高度', '#' + a.blockNumber], ['运行编号', a.runId],
          ['用户地址', <>{a.user}<CopyButton value={a.user}/></>],
          ['金库地址', <>{manifest.vault}<CopyButton value={manifest.vault}/></>],
          ['会话地址', <>{a.session}<CopyButton value={a.session}/></>],
        ]}/>
      </section>
      <div className="stack">
        {live && <WalletActions app={app}/>}
        {a.phase === 'ACTIVE' && <>
          <section className="card section stack">
            <h2>协同清退</h2><p className="muted">先停止新单并核对双方账目，再一次性兑付差额并退回余款。</p>
            {preparation?.status === 'WAITING' && <Info warn>请先处理未决请求
              {preparation.pendingIds.map(id => <div key={id}><a href={requestLink(id)}>{id}</a><CopyButton value={id}/></div>)}</Info>}
            {preparation?.status === 'READY' ? <>
              <Details fields={[['清单 · 服务商 A', amount(preparation.list.totalA)], ['清单 · 服务商 B', amount(preparation.list.totalB)]]}/>
              {live ? <Button onClick={() => download('close.json', JSON.stringify(preparation.list, null, 2))}><Download/>下载待签清单</Button>
                : <Button kind="primary" onClick={() => setChoice('close')}>协同清退</Button>}
            </> : <Button kind="primary" disabled={busy || a.gate === 'UNAVAILABLE'} onClick={() => setChoice('prepare')}>
              {a.gate === 'CLOSING' ? '重新核对清单' : '准备关账'}</Button>}
          </section>
          {!live && <section className="card section stack">
            <h2>单方退出</h2><p className="muted">冻结后开启 24 小时挑战窗口。到期前服务商可以结算，用户可在到期后提取余款。</p>
            <Button onClick={() => setChoice('freeze')}><Snowflake/>冻结金库</Button>
          </section>}
        </>}
        {a.phase === 'FROZEN' && <section className="card section stack">
          <h2>挑战窗口</h2><p>截止时间 {dateTime(end, true)}</p>
          {!live && (expired ? <Button kind="primary" onClick={() => setChoice('withdraw')}>提取余款</Button>
            : <><Info>到期前可在<a href="#settlements">结算中心</a>兑付已收票。推进时间将结束兑付窗口。</Info>
              <Button onClick={() => act({ type: 'advance' }, '演示时间已推进至截止时刻')}>模拟推进至截止时间</Button></>)}
        </section>}
        {a.phase === 'CLOSED' && <section className="card section stack">
          <h2>本轮已清退</h2>
          {ledger.refund != null && <Details fields={[
            ['服务商 A 实收', amount(a.settledA)], ['服务商 B 实收', amount(a.settledB)],
            ['退回主钱包', amount(ledger.refund) + ' Token'],
          ]}/>}
          <p className="muted">已结束本轮兑付，重新开通后两家服务商的水位将从零开始。</p>
          {!live && <Button kind="primary" onClick={() => setChoice('open')}>重新开通</Button>}
        </section>}
      </div>
    </div>
    {choice && <Modal title={descriptions[choice][0]} onClose={() => setChoice(undefined)}>
      <p>{descriptions[choice][1]}</p>
      {choice === 'open' && <label>入金金额 (Token)<input inputMode="decimal" value={deposit} onChange={e => setDeposit(e.target.value)}/></label>}
      <div className="row end"><Button onClick={() => setChoice(undefined)}>取消</Button>
        <Button disabled={busy} kind="primary" onClick={confirm}>确认{descriptions[choice][0]}</Button></div>
    </Modal>}
  </>
}
