import { useState } from 'react'
import { ArrowRight, Check, RefreshCw } from 'lucide-react'
import { amount, check, isPending, isUInt, merchants, money, newId, requestLink, short, validId } from './model.mts'
import example from '../../testing/v1.json' with { type: 'json' }
import type { Merchant, Order } from './model.mts'
import { Button, Details, gateNames, Info, Provider, Select } from './ui.tsx'
import type { Connected } from './usePlatform.tsx'

export function Invoke({ app }: { app: Connected }) {
  const { ledger, live, busy, act, send, notify } = app
  const { account: a, manifest } = ledger
  const fixture = live && manifest.runId === example.manifest.runId
  const [provider, setProvider] = useState<Merchant>('A')
  const [units, setUnits] = useState('100')
  const [price, setPrice] = useState('0.01')
  const [limit, setLimit] = useState(fixture ? amount(example.reservation.limit) : '2.00')
  const [mode, setMode] = useState<Order['mode']>('SIGN')
  const [id, setId] = useState(() => fixture ? example.reservation.requestId : newId())
  const [warning, setWarning] = useState('')
  const unresolved = ledger.calls.find(r => isPending(r) && (r.provider === provider || a.gate === 'PAUSED'))
  const blocked = a.gate !== 'OPEN' || !!unresolved
  function total() {
    try { return isUInt(units) && units !== '0' ? BigInt(units) * BigInt(money(price)) : null }
    catch { return null }
  }
  let cap: bigint | undefined
  try { cap = BigInt(money(limit)) } catch { /* 金额输入中 */ }
  const fee = live ? null : total()
  const remaining = a.available == null || cap == null ? null : BigInt(a.available) - cap
  const estimate = remaining != null && remaining >= 0n && fee != null && cap != null && fee <= cap && mode !== 'DECLINE'
  const duplicate = ledger.calls.find(r => r.id === id)
  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (busy || blocked) return
    try {
      check(validId(id), '编号只允许 1 至 64 位字母、数字、下划线和短横线')
      check(!ledger.calls.some(r => r.id === id), '本地已有相同请求编号，请在调用记录中核对')
      const cap = money(limit)
      check(a.available != null && BigInt(cap) <= BigInt(a.available), '预留上限超过可用额度')
      if (live) {
        const ok = await send({ type: 'reserve', row: { id, provider, limit: cap, at: Date.now(), state: 'UNKNOWN' } })
        if (ok) notify('已收到网关回执，可在详情中核对状态')
        location.hash = requestLink(id)
        return
      } else {
        const fee = total()
        check(fee != null, '用量应为正整数，单价至少为 0.01')
        check(fee <= BigInt(cap), '实际费用超过预留上限')
        const ok = act({ type: 'invoke', order: { id, provider, limit: cap, units, unitPrice: money(price), mode } },
          mode === 'SIGN' ? '调用成功，已登记 ' + amount(fee) + ' Token' : '调用已交付，请在请求详情中完成核对')
        if (!ok) return
      }
      location.hash = mode === 'SIGN' ? 'records' : requestLink(id)
    } catch (e) { if (e instanceof Error) setWarning(e.message) }
  }
  return <>
    <h1>API 调用</h1>
    {fixture ? <Info>样例网关仅回放一笔预录请求，已填入服务商 A、请求编号和预留上限。不会发送链上交易。</Info>
      : live && <Info>网关模式只预留额度。由服务商完成交付后，在调用记录的详情中提交已签名的确认数据或报告拒签。</Info>}
    <div className="columns invoke">
      <form className="card section stack" onSubmit={submit} onChange={() => setWarning('')}>
        <h2>{live ? '新建预留' : '新建调用'}</h2>
        <fieldset><legend>选择服务商</legend>
          <div className="choices">{merchants.map(p =>
            <button type="button" disabled={fixture && p === 'B'} aria-pressed={p === provider} key={p} onClick={() => { setProvider(p); setWarning('') }}>
              <Provider id={p}/><small>{short(manifest[`provider${p}`])}</small>
              {provider === p && <Check size={17}/>}
            </button>)}</div>
        </fieldset>
        <label>请求编号<div className="suffix">
          <input required readOnly={fixture} value={id} maxLength={64} onChange={e => setId(e.target.value)}/>
          {!fixture && <button type="button" aria-label="生成请求编号" onClick={() => setId(newId())}><RefreshCw size={16}/></button>}
        </div></label>
        {!live && <div className="pair">
          <label>用量<input required inputMode="numeric" value={units} onChange={e => setUnits(e.target.value)}/></label>
          <label>单价 (Token)<input required inputMode="decimal" value={price} onChange={e => setPrice(e.target.value)}/></label>
        </div>}
        <label>预留上限 (Token)<input required readOnly={fixture} inputMode="decimal" value={limit} onChange={e => setLimit(e.target.value)}/></label>
        {!live && <label>签认方式<Select value={mode} onChange={e => setMode(e.target.value as Order['mode'])}>
          <option value="SIGN">正常签认</option><option value="DECLINE">模拟拒签，保留预留</option>
          <option value="DROP_REPLY">模拟确认回执丢失</option></Select></label>}
        {warning && <Info warn>{warning}</Info>}
        {unresolved || duplicate ? <Info warn>已有相关请求，请先<a href={requestLink((unresolved ?? duplicate)!.id)}>核对原请求</a>。</Info>
          : blocked && <Info warn>当前账户暂停接单，请先核对<a href="#vault">金库状态</a>。</Info>}
        <Button type="submit" kind="primary" disabled={blocked || busy || !!duplicate}>{live ? '提交预留' : '确认调用'}<ArrowRight/></Button>
      </form>
      <section className="card section stack">
        <h2>费用预览</h2>
        <Details fields={[
          ['网关状态', gateNames[a.gate]], ['可用额度', amount(a.available)], ['在途预留', amount(a.reserved)],
          ['服务商', '服务商 ' + provider], ['本轮累计', amount(a[`registered${provider}`])],
        ]}/>
        <div className="preview" aria-live="polite">{live ? '本次预留上限' : '本次费用'}
          <strong>{amount(live ? cap : fee)} <span>Token</span></strong></div>
        {remaining != null && remaining < 0n ? <Info warn>预留上限超过可用额度 {amount(-remaining)} Token。</Info>
          : cap != null && fee != null && fee > cap ? <Info warn>费用超过预留上限 {amount(fee - cap)} Token。</Info>
          : remaining != null && !blocked && <Details fields={[
            ['预留后可用', amount(remaining)],
            ...(estimate ? [['登记后释放', amount(cap! - fee!)], ['登记后可用', amount(BigInt(a.available!) - fee!)]] as [string,string][] : []),
          ]}/>}
        <p className="muted">预留上限仅占用可用额度。登记后按实际用量计费，未使用的预留自动释放。</p>
      </section>
    </div>
  </>
}
