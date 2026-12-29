import { useState } from 'react'
import { BookOpen, FlaskConical, PlugZap, RotateCcw } from 'lucide-react'
import type { Platform } from './usePlatform.tsx'
import { message, parseManifest } from './gateway.mts'
import { Button, Details, Info, Modal } from './ui.tsx'

export function Settings({ app }: { app: Platform }) {
  const [input, setInput] = useState(app.manifest ? JSON.stringify(app.manifest, null, 2) : '')
  const [reset, setReset] = useState(false)
  const [issue, setIssue] = useState('')
  const { live, busy, connect, ledger, error } = app
  async function submit() {
    setIssue('')
    try {
      const m = parseManifest(input)
      if (await connect(m)) {
        app.notify('已连接网关 ' + m.runId)
        location.hash = 'overview'
      }
    } catch (e) { setIssue(message(e)) }
  }
  return <>
    <h1>接入设置</h1>
    <div className="columns">
      <section className="card section stack">
        <h2 className="row"><PlugZap size={19}/>本机网关</h2>
        <p className="muted">启动网关后，粘贴本轮公开的 deployment.json。浏览器通过同源 /gateway 代理访问网关，默认指向本机 3001 端口。</p>
        <label>公开部署信息<textarea spellCheck={false} rows={9} value={input} onChange={e => setInput(e.target.value)}
          placeholder={'{"runId":"…","chainId":"31337","user":"0x…",…}'}/></label>
        <Info warn>请勿输入私钥或 keys.local.json。页面只需公开的部署信息。</Info>
        {(issue || error) && <p className="error" role="alert">{issue || error}</p>}
        <Button kind="primary" disabled={busy || !input.trim()} onClick={submit}>{live ? '重新连接' : '连接网关'}</Button>
      </section>
      <div className="stack">
        <section className="card section stack">
          <h2>当前环境</h2>
          <Details fields={[
            ['数据来源', live ? '网关 HTTP v1' : '浏览器演示数据'],
            ['运行编号', ledger?.account.runId ?? '—'], ['链 ID', ledger?.manifest.chainId ?? '—'],
            ['同步方式', live ? '每 15 秒及手动刷新' : '本地保存'],
          ]}/>
        </section>
        <section className="card section stack">
          <h2 className="row"><FlaskConical size={19}/>本地演示</h2>
          <p className="muted">模拟两家服务商共享 100.00 Token 的预算。操作只保存在此浏览器，不发送交易。</p>
          {live ? <Button onClick={async () => { if (await connect(null)) location.hash = 'overview' }} disabled={busy}>返回演示模式</Button>
            : <Button onClick={() => setReset(true)}><RotateCcw/>重置演示数据</Button>}
        </section>
      </div>
    </div>
    {reset && <Modal title="重置演示数据" onClose={() => setReset(false)}>
      <p>将清除当前浏览器中的模拟账本，恢复初始的两周示例记录。网关数据不受影响。</p>
      <div className="row end"><Button onClick={() => setReset(false)}>取消</Button>
        <Button kind="primary" onClick={() => { app.act({ type: 'reset' }, '演示数据已重置'); setReset(false) }}>确认重置</Button></div>
    </Modal>}
  </>
}

export function Guide() {
  return <>
    <h1>使用指南</h1>
    <section className="card section stack guide">
      <h2 className="row"><BookOpen size={19}/>演示模式下从调用到结算</h2>
      <p>演示账本保存在当前浏览器。你可以在这里体验完整流程，所有操作都不会发起链上交易。</p>
      <ol>
        <li><a href="#invoke">发起调用</a>。选择服务商、用量、单价和预留上限，两家共享可用额度。金额按测试代币计，最小单位为 0.01 Token。</li>
        <li><a href="#records">核对记录</a>。正常签认按实耗登记。如选择拒签，两家暂停新单，进入详情补签即可恢复。回执丢失时核对原请求，避免重复消费。</li>
        <li><a href="#settlements">结算差额</a>。服务商凭最新已收票领取累计额与已结水位的差额。账上余额减少，可用额度不重复扣减。</li>
        <li><a href="#vault">退出金库</a>。准备关账后由双方配合清退，或冻结金库，等待 24 小时挑战窗口结束后提款。演示模式可推进时间。</li>
      </ol>
      <h2>如何核算可用额度</h2>
      <p>可用额度 = 金库余额 − 两家已登记未结金额 − 在途预留。账户停止接单或状态无法核实时显示为 “—”。概览的消费趋势按本地日期汇总已登记费用，卡片曲线显示近期账本变动。</p>
      <h2>连接本机网关</h2>
      <p>在<a href="#settings">接入设置</a>中粘贴本轮公开的 deployment.json。请勿输入私钥。连接后可预留额度、查询回执、核对结算进度和准备关账。调用记录只包含本浏览器在本轮保存或查询过的请求。</p>
      <p>提交预留只会占用额度。服务商交付后，请在外部客户端签票，再到请求详情导入已签名的 Confirmation。如决定拒签，请在详情中报告拒签。</p>
      <p>金库显示「未开通」时，请先用主钱包授权并开通。服务商用自己的钱包兑付，用户用主钱包清退、冻结或提款。交易完成后刷新页面查看结果。</p>
    </section>
  </>
}
