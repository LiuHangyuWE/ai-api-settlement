import { useState } from 'react'
import { ArrowRight, Check, RefreshCw } from 'lucide-react'
import { amount, check, isPending, isUInt, merchants, money, newId, short, validId } from './model.mts'
import type { Merchant, Order } from './model.mts'
import { Button, Details, gateNames, Info, Provider, Select } from './ui.tsx'
import type { Connected } from './usePlatform.tsx'

export function Invoke({ app }: { app: Connected }) {
  const { ledger, live, busy, act, send, notify } = app
  const { account: a, manifest } = ledger
  const [provider, setProvider] = useState<Merchant>('A')
  const [units, setUnits] = useState('100')
  const [price, setPrice] = useState('0.01')
  const [limit, setLimit] = useState('2.00')
  const [mode, setMode] = useState<Order['mode']>('SIGN')
  const [id, setId] = useState(newId)
  const [warning, setWarning] = useState('')
  const blocked = a.gate !== 'OPEN' || (!live && ledger.calls.some(r => r.provider === provider && isPending(r)))
  function total() {
    try { return isUInt(units) && units !== '0' ? BigInt(units) * BigInt(money(price)) : null }
    catch { return null }
  }
  async function submit(e: React.FormEvent) {
    e.preventDefault()
    try {
      check(validId(id), '编号只允许 1 至 64 位字母、数字、下划线和短横线')
      check(!ledger.calls.some(r => r.id === id), '本地已有相同请求编号，请在调用记录中核对')
      const cap = money(limit)
      check(a.available != null && BigInt(cap) <= BigInt(a.available), '预留上限超过可用额度')
      if (live) {
        const ok = await send({ type: 'reserve', row: { id, provider, limit: cap, at: Date.now(), state: 'UNKNOWN' } })
        if (ok) notify('已收到网关回执，可在详情中核对状态')
      } else {
        const fee = total()
        check(fee != null, '用量应为正整数，单价至少为 0.01')
        check(fee <= BigInt(cap), '实际费用超过预留上限')
        const ok = act({ type: 'invoke', order: { id, provider, limit: cap, units, unitPrice: money(price), mode } },
          mode === 'SIGN' ? '调用成功，已登记 ' + amount(fee) + ' Token' : '调用已交付，请在请求详情中完成核对')
        if (!ok) return
      }
      location.hash = 'records'
    } catch (e) { if (e instanceof Error) setWarning(e.message) }
  }
  return <>
    <h1>API 调用</h1>
    {live && <Info>网关模式只预留额度。由服务商完成交付后，在调用记录的详情中提交已签名的确认数据或报告拒签。</Info>}
    <div className="columns invoke">
      <form className="card section stack" onSubmit={submit} onChange={() => setWarning('')}>
        <h2>{live ? '新建预留' : '新建调用'}</h2>
        <fieldset><legend>选择服务商</legend>
          <div className="choices">{merchants.map(p =>
            <button type="button" aria-pressed={p === provider} key={p} onClick={() => { setProvider(p); setWarning('') }}>
              <Provider id={p}/><small>{short(manifest[`provider${p}`])}</small>
              {provider === p && <Check size={17}/>}
            </button>)}</div>
        </fieldset>
        <label>请求编号<div className="suffix">
          <input required value={id} maxLength={64} onChange={e => setId(e.target.value)}/>
          <button type="button" aria-label="生成请求编号" onClick={() => setId(newId())}><RefreshCw size={16}/></button>
        </div></label>
        {!live && <div className="pair">
          <label>用量<input required inputMode="numeric" value={units} onChange={e => setUnits(e.target.value)}/></label>
          <label>单价 (Token)<input required inputMode="decimal" value={price} onChange={e => setPrice(e.target.value)}/></label>
        </div>}
        <label>预留上限 (Token)<input required inputMode="decimal" value={limit} onChange={e => setLimit(e.target.value)}/></label>
        {!live && <label>签认方式<Select value={mode} onChange={e => setMode(e.target.value as Order['mode'])}>
          <option value="SIGN">正常签认</option><option value="DECLINE">模拟拒签，保留预留</option>
          <option value="DROP_REPLY">模拟确认回执丢失</option></Select></label>}
        {warning && <Info warn>{warning}</Info>}
        {blocked && <Info warn>当前账户或所选服务商暂停接单，请先核对<a href="#records">调用记录</a>或<a href="#vault">金库状态</a>。</Info>}
        <Button type="submit" kind="primary" disabled={blocked || busy}>{live ? '提交预留' : '确认调用'}<ArrowRight/></Button>
      </form>
      <section className="card section stack">
        <h2>费用预览</h2>
        <Details fields={[
          ['网关状态', gateNames[a.gate]], ['可用额度', amount(a.available)], ['在途预留', amount(a.reserved)],
          ['服务商', '服务商 ' + provider], ['本轮累计', amount(a[`registered${provider}`])],
        ]}/>
        {!live && <div className="preview">本次费用<strong>{amount(total())} <span>Token</span></strong></div>}
        <p className="muted">预留上限仅占用可用额度。登记后按实际用量计费，未使用的预留自动释放。</p>
      </section>
    </div>
  </>
}
