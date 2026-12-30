import { useEffect, useRef, useState } from 'react'
import { ArrowRight, Check, RefreshCw, Snowflake, WalletCards } from 'lucide-react'
import type { Manifest } from '../../protocol/v1.ts'
import type { Platform } from './usePlatform.tsx'
import { amount, dateTime, money, short } from './model.mts'
import { Button, CopyButton, Details, Info, Modal } from './ui.tsx'
import { inspectWallet, sendWalletAction, walletReceipt } from './wallet.mts'
import type { WalletAction, WalletProvider } from './wallet.mts'

type ConnectedWallet = Awaited<ReturnType<typeof inspectWallet>>
type Injected = WalletProvider & {
  on?: (event: string, callback: () => void) => void
  removeListener?: (event: string, callback: () => void) => void
}
function injected() {
  return (window as Window & { ethereum?: Injected }).ethereum
}
const labels = { approve: '授权测试代币', open: '开通金库', freeze: '冻结金库', withdraw: '提取余款' }
const phaseNames = { EMPTY: '未开通', ACTIVE: '活跃', FROZEN: '已冻结', CLOSED: '已清退' }

function pendingHash(key: string) {
  try {
    const hash = sessionStorage.getItem(key)
    if (hash && /^0x[0-9a-f]{64}$/i.test(hash)) return hash
  } catch { /* 无存储权限时只跟踪本页提交 */ }
}

export default function WalletPanel({ app, manifest: m }: { app: Platform; manifest: Manifest }) {
  const key = ['apivault.tx', m.chainId, m.vault, m.runId, m.user].join('.')
  const [wallet, setWallet] = useState<ConnectedWallet>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [deposit, setDeposit] = useState('100.00')
  const [choice, setChoice] = useState<WalletAction>()
  const [pending, setPending] = useState(() => pendingHash(key))
  const [lastTx, setLastTx] = useState<{ hash: string; state: 'failed' | 'success' }>()
  const [poll, setPoll] = useState(0)
  const generation = useRef(0)
  const account = app.ledger?.account
  const provider = injected()
  const snapshot = wallet?.snapshot
  const offline = !account
  const locked = busy || !!pending || app.busy
  let units: string | undefined
  try { units = money(deposit) } catch { /* 输入中，不构建交易 */ }

  useEffect(() => {
    if (!provider || !wallet) return
    function changed() {
      generation.current++
      setWallet(undefined)
      setChoice(undefined)
      setError('钱包账户或网络已变更，请重新连接核对。')
    }
    const events = ['accountsChanged', 'chainChanged', 'disconnect']
    for (const event of events) provider.on?.(event, changed)
    return () => {
      generation.current++
      for (const event of events) provider?.removeListener?.(event, changed)
    }
  }, [provider, !!wallet])

  async function connect(request: boolean) {
    const current = generation.current
    setError('')
    setBusy(true)
    try {
      const target = injected()
      if (!target) throw new Error('未检测到浏览器钱包。请在带钱包扩展的浏览器中打开本机应用。')
      const result = await inspectWallet(target, m, account, request)
      if (current !== generation.current) return
      if (!wallet && BigInt(result.balance) > 0n) setDeposit(amount(result.balance).replaceAll(',', ''))
      setWallet(result)
    } catch (e) {
      setWallet(undefined)
      setError(e instanceof Error ? e.message : '连接失败，请检查钱包和本地链。')
    } finally { setBusy(false) }
  }

  // 只查询已提交的哈希，离开页面或等待超时均不重发交易。
  const refresh = useRef(app.refresh)
  refresh.current = app.refresh
  useEffect(() => {
    if (!pending || !provider) return
    let stopped = false, timer: number
    let attempts = 0
    async function checkReceipt() {
      try {
        const state = await walletReceipt(provider!, pending!)
        if (stopped) return
        if (state === 'pending') {
          if (++attempts >= 30) setError('尚未取得交易回执，请稍后再查询。')
          else timer = window.setTimeout(checkReceipt, 2000)
          return
        }
        try { sessionStorage.removeItem(key) } catch { /* 浏览器禁用了存储 */ }
        setBusy(true)
        try {
          const result = await inspectWallet(provider!, m, undefined)
          if (stopped) return
          setWallet(result)
          setError(state === 'failed' ? '交易执行失败，链上状态未变更。' : '')
        } catch {
          if (stopped) return
          setWallet(undefined)
          setError('已获取交易回执，请重新连接钱包核对链上状态。')
        }
        setLastTx({ hash: pending!, state })
        setPending(undefined)
        void refresh.current()
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : '无法读取回执，请稍后再查询。')
      } finally { if (!stopped) setBusy(false) }
    }
    void checkReceipt()
    return () => { stopped = true; clearTimeout(timer) }
  }, [pending, provider, key, poll, m])

  async function submit() {
    if (!provider || !snapshot || !choice || locked) return
    const action = choice
    setBusy(true)
    setError('')
    setChoice(undefined)
    setLastTx(undefined)
    try {
      const hash = await sendWalletAction(provider, m, snapshot, action, units)
      try { sessionStorage.setItem(key, hash) } catch { /* 仅在当前页查询 */ }
      setPending(hash)
    } catch (e) {
      setError(e instanceof Error ? e.message : '未能提交交易，请在钱包中核对。')
    } finally { setBusy(false) }
  }

  const approved = wallet && units && BigInt(wallet.allowance) >= BigInt(units)
  const enough = wallet && units && BigInt(wallet.balance) >= BigInt(units)
  const stale = account && snapshot && (account.phase !== snapshot.phase || account.epoch !== snapshot.epoch
    || account.balance !== snapshot.balance)
  const due = wallet && wallet.timestamp >= Number(wallet.snapshot.deadline)
  return <section className="card section stack wallet-panel">
    <div className="row between">
      <h2 className="row"><WalletCards size={19}/>测试主钱包</h2>
      {wallet && <button className="link" onClick={() => connect(false)} disabled={locked}>
        <RefreshCw size={14}/>核对链上状态</button>}
    </div>
    {!wallet && <>
      <p className="muted">使用本地链 31337 上的 {short(m.user)}。所有交易都需在钱包中单独确认，网页不会读取私钥。</p>
      <Button kind="primary" disabled={busy || !!pending} onClick={() => connect(true)}>{busy ? '正在核对' : '连接浏览器钱包'}</Button>
    </>}
    {wallet && snapshot && <>
      <Details fields={[
        ['钱包地址', <>{short(wallet.address)}<CopyButton value={wallet.address}/></>],
        ['钱包余额', amount(wallet.balance) + ' Token'],
        ['链上阶段', phaseNames[snapshot.phase] + ' · 第 ' + snapshot.epoch + ' 轮'],
        ...(offline ? [['链上金库余额', amount(snapshot.balance) + ' Token']] as [string, string][] : []),
      ]}/>
      {stale ? <Info warn>网关和钱包的快照不同，请刷新账户并核对链上状态后再操作。</Info>
        : snapshot.phase === 'ACTIVE' ? <>
          <p className="muted">冻结后停止签票，服务商仍可在 24 小时内兑付。挑战期结束后可提取余款。</p>
          <Button disabled={locked} onClick={() => setChoice('freeze')}><Snowflake/>冻结金库</Button>
        </> : snapshot.phase === 'FROZEN' ? <>
          <Details fields={[['当前区块时间', dateTime(wallet.timestamp * 1000, true)],
            ['挑战期截止', dateTime(Number(snapshot.deadline) * 1000, true)]]}/>
          {!due && <p className="muted">以链上区块时间为准。到期后请核对链上状态。</p>}
          <Button kind="primary" disabled={locked || !due} onClick={() => setChoice('withdraw')}>提取余款</Button>
        </> : offline ? <Info>恢复网关连接后再开通新一轮。</Info> : <>
          <label>入金金额 (Token)<input inputMode="decimal" value={deposit} disabled={locked}
            onChange={e => setDeposit(e.target.value)}/></label>
          <div className="row wallet-steps">
            <span className={approved ? 'done' : 'active'}>{approved ? <Check size={15}/> : '1'} 授权</span>
            <ArrowRight size={14}/><span className={approved ? 'active' : ''}>2 开通</span>
            <small>已授权 {amount(wallet.allowance)}</small>
          </div>
          {!units ? <Info warn>请输入大于零且至多两位小数的金额。</Info>
            : !enough && <Info warn>入金金额超过钱包余额。</Info>}
          <Button kind="primary" disabled={locked || !enough} onClick={() => setChoice(approved ? 'open' : 'approve')}>
            {approved ? labels.open : labels.approve}</Button>
        </>}
    </>}
    {pending && <Info>{provider ? '正在等待链上确认' : '请启用浏览器钱包并刷新页面以核对交易'}　{short(pending)}<CopyButton value={pending}/>
      <button className="link" disabled={busy || !provider} onClick={() => { setError(''); setPoll(n => n + 1) }}>查询回执</button></Info>}
    {lastTx && <div className="row between muted" role="status">{lastTx.state === 'success' ? '交易已确认' : '交易执行失败'}
      <span>{short(lastTx.hash)}<CopyButton value={lastTx.hash}/></span></div>}
    {error && <p className="error" role="alert">{error}</p>}
    {choice && snapshot && <Modal title={labels[choice]} onClose={() => setChoice(undefined)}>
      <Info warn>{choice === 'approve' ? '只授权下方金额。授权成功后仍需另行确认入金。'
        : choice === 'open' ? '金库会从当前主钱包转入测试代币，并启用本轮会话地址。'
        : choice === 'freeze' ? '冻结不可撤销。未签认的请求将无法继续登记，24 小时内不能提款。'
        : '可提余款将退回主钱包，本轮随即清退。'}</Info>
      <Details fields={[
        ['网络', '本地测试链 31337'], ['主钱包', m.user], ['金库', m.vault],
        ...choice === 'approve' || choice === 'open' ? [
          ['代币合约', m.token], ['金额', amount(units) + ' Token'],
          ...choice === 'open' ? [['会话地址', m.session]] : [],
        ] as [string, string][] : [['当前金库余额', amount(snapshot.balance) + ' Token']] as [string, string][],
      ]}/>
      <div className="row end actions"><Button onClick={() => setChoice(undefined)}>取消</Button>
        <Button disabled={locked || !!stale} kind="primary" onClick={submit}>前往钱包确认</Button></div>
    </Modal>}
  </section>
}
