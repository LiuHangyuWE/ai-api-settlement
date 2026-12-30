import { useId, useState } from 'react'
import { ArrowRight, CircleCheck, Clock3, Download, Eye, EyeOff, Plus, Wallet } from 'lucide-react'
import type { Ledger, Merchant } from './model.mts'
import { amount, clock, isPending, merchants, metrics, percent, requestLink, timeline } from './model.mts'
import { Button, exportCalls, gateNames, Info, Provider, Select } from './ui.tsx'
import { CallTable } from './Records.tsx'
import type { Connected } from './usePlatform.tsx'

const colors = { A: '#3465ff', B: '#10bda3' }

// 在局部极值处使用水平切线，其余点取相邻斜率的调和平均，避免曲线过冲。
function curve(values: number[], max: number, width: number, height: number) {
  const step = width / (values.length - 1)
  const y = values.map(v => height - v * height / max)
  const slope = y.map((v, i) => {
    const a = v - y[i - 1], b = y[i + 1] - v
    return a * b > 0 ? 2 * a * b / (a + b) : 0
  })
  let d = 'M0 ' + y[0]
  for (let i = 1; i < values.length; i++) {
    const from = y[i - 1] + slope[i - 1] * .4
    const to = y[i] - slope[i] * .4
    d += ` C${step * (i - .6)} ${from}, ${step * (i - .4)} ${to}, ${step * i} ${y[i]}`
  }
  return d
}

function Series({ values, color, max, small = false }: {
  values: number[]; color: string; max: number; small?: boolean
}) {
  const id = useId()
  const d = curve(values, max, 600, 200)
  return <svg className={small ? 'sparkline' : 'series'} aria-hidden="true"
    viewBox="0 0 600 200" preserveAspectRatio="none">
    <defs><linearGradient id={id} x2="0" y2="1">
      <stop stopColor={color} stopOpacity={small ? '.23' : '.18'}/>
      <stop offset="1" stopColor={color} stopOpacity=".005"/>
    </linearGradient></defs>
    <path d={d + ' L600 200 L0 200 Z'} fill={`url(#${id})`}/>
    <path d={d} fill="none" stroke={color} strokeWidth={small ? 2 : 2.6}
      strokeLinecap="round" vectorEffect="non-scaling-stroke"/>
  </svg>
}

function sparklines(ledger: Ledger) {
  const { budget } = metrics(ledger.account)
  const events = [
    ...ledger.transfers.map(t => ({ at: t.at, paid: BigInt(t.amount), fee: 0n })),
    ...ledger.calls.filter(c => !!c.cumulative).map(c => ({ at: c.at!, paid: 0n, fee: BigInt(c.fee!) })),
  ].sort((a, b) => a.at - b.at)
  let paid = 0n, spent = 0n
  const points = events.map(e => {
    paid += e.paid
    spent += e.fee
    return [Number(budget - paid), Number(paid), Number(spent - paid)]
  })
  return [0, 1, 2].map(index => {
    const series = points.slice(-25).map(p => p[index])
    const min = Math.min(...series)
    const span = Math.max(...series) - min
    return span ? series.map(v => 0.14 + 0.78 * (v - min) / span) : []
  })
}

function Metrics({ ledger, live }: { ledger: Ledger; live: boolean }) {
  const [hidden, setHidden] = useState(() => {
    try { return localStorage.getItem('apivault.hideBalance') === 'yes' } catch { return false }
  })
  const a = ledger.account
  const { pending, budget, settled } = metrics(a)
  const remaining = a.available == null ? null : percent(BigInt(a.available), budget)
  const stats = [
    { label: '金库余额', value: a.balance, icon: Wallet, color: '#3567ff', note: '链上快照余额' },
    { label: '已结算', value: settled, icon: CircleCheck, color: '#0db996', note: '两家已结水位之和' },
    { label: '待结算', value: pending, icon: Clock3, color: '#ff962e', note: '已登记且未兑付' },
  ]
  const lines = live || a.phase === 'CLOSED' ? null : sparklines(ledger)
  return <div className="metrics">
    <section className="balance">
      <div className="row">可用额度
        <button onClick={() => {
          setHidden(!hidden)
          try { localStorage.setItem('apivault.hideBalance', hidden ? 'no' : 'yes') } catch { /* 仅当前页面 */ }
        }} aria-label={hidden ? '显示可用额度' : '隐藏可用额度'}>
          {hidden ? <EyeOff size={17}/> : <Eye size={17}/>}
        </button>
      </div>
      <div className="main-amount">{hidden ? '••••' : amount(a.available)} <span>Token</span></div>
      <div className="progress-block">
        {a.phase === 'CLOSED' || remaining == null ? <span>{gateNames[a.gate]}</span> : <>
          <div className="progress"><i style={{ width: hidden ? '0%' : remaining + '%' }}/></div>
          <div className="between row"><span>本轮预算 {hidden ? '••••' : amount(budget)}</span>
            <span>{hidden ? '' : remaining + '%'}</span></div>
        </>}
      </div>
    </section>
    {stats.map(({ label, icon: Icon, value, color, note }, i) =>
      <section className="card stat" key={label}>
        <div className="row"><span className="tile" style={{ color, background: color + '18' }}><Icon size={18}/></span>{label}</div>
        <div className="stat-amount">{a.phase === 'CLOSED' && i === 2 ? '—' : amount(value)} <span>Token</span></div>
        {lines?.[i].length ? <Series small values={lines[i]} max={1} color={color}/> : <p className="muted">{note}</p>}
      </section>)}
  </div>
}

function Reconciliation({ ledger }: { ledger: Ledger }) {
  const a = ledger.account
  return <section className="card chart-card reconciliation">
    <div className="row between"><h2>本轮结算进度</h2><a className="link" href="#settlements">结算中心 <ArrowRight size={15}/></a></div>
    {merchants.map(p => {
      const paid = BigInt(a[`settled${p}`])
      const registered = BigInt(a[`registered${p}`])
      const consistent = paid <= registered
      return <div key={p}>
        <div className="row between">
          <Provider id={p}/>
          <span>{consistent ? `已结算 ${amount(paid)} / ${amount(registered)}` : '已结水位超过登记额'}</span>
        </div>
        <div className="progress"><i style={{
          background: colors[p], width: consistent ? percent(paid, registered) + '%' : '0',
        }}/></div>
      </div>
    })}
    <div className="row between muted"><span>在途预留 {amount(a.reserved)} Token</span><span>区块 #{a.blockNumber}</span></div>
  </section>
}

function Trend({ ledger }: { ledger: Ledger }) {
  const [range, setRange] = useState(14)
  const [index, setIndex] = useState<number>()
  const days = timeline(ledger, range, clock(ledger))
  const max = Math.max(...days.flatMap(d => [Number(d.A), Number(d.B)])) / 100
  const tick = Math.max(.01, Math.ceil(max / 4 * (max < 1 ? 100 : 1)) / (max < 1 ? 100 : 1))
  const active = index == null ? undefined : days[index]
  const x = (i: number) => (100 * i / (range - 1)) + '%'
  return <section className="card trend chart-card">
    <div className="row between"><h2>消费趋势</h2>
      <Select aria-label="消费趋势统计周期" value={range}
        onChange={e => { setRange(Number(e.target.value)); setIndex(undefined) }}>
        {[7, 14, 30].map(d => <option key={d} value={d}>近 {d} 天</option>)}</Select>
    </div>
      <div className="legend row">{merchants.map(p => <span key={p}><i style={{ background: colors[p] }}/>服务商 {p}</span>)}</div>
      <div className="plot" tabIndex={0} role="group" aria-label="每日消费，使用左右方向键查看"
        onPointerMove={e => {
          const rect = e.currentTarget.getBoundingClientRect()
          setIndex(Math.min(range - 1, Math.max(0, Math.round((e.clientX - rect.left) / rect.width * (range - 1)))))
        }} onPointerLeave={() => setIndex(undefined)} onBlur={() => setIndex(undefined)}
        onKeyDown={e => {
          if (['ArrowRight', 'ArrowLeft'].includes(e.key)) {
            e.preventDefault()
            setIndex(Math.max(0, Math.min(range - 1, (index ?? -1) + (e.key === 'ArrowRight' ? 1 : -1))))
          }
        }}>
        {[0,1,2,3,4].map(i => <div className="y-line" style={{ bottom: i * 25 + '%' }} key={i}>
          <span>{Number((tick * i).toFixed(2))}</span></div>)}
        {Array.from({ length: 7 }, (_, i) => Math.round((range - 1) / 6 * i)).map(i =>
          <span key={i} className="x-label" style={{ left: x(i) }}>{days[i].label}</span>)}
        {merchants.map(p => <Series key={p} color={colors[p]} values={days.map(d => Number(d[p]))} max={tick * 400}/>)}
        {index != null && active && <div className="cursor" style={{ left: x(index) }}>
          {merchants.map(p => <i key={p} style={{ background: colors[p], bottom: Number(active[p]) / (tick * 4) + '%' }}/>)}
          <div className={'tooltip ' + (index > range / 2 ? 'left' : '')} aria-live="polite">
            <b>{active.label}</b>
            {merchants.map(p => <div key={p}><i style={{ background: colors[p] }}/>服务商 {p}<strong>{amount(active[p])}</strong></div>)}
          </div>
        </div>}
      </div>
  </section>
}

function Split({ ledger }: { ledger: Ledger }) {
  const [focus, setFocus] = useState<Merchant>()
  const a = ledger.account
  const { spent } = metrics(a)
  const first = percent(BigInt(a.registeredA), spent)
  const shares = { A: first, B: spent ? Number((100 - first).toFixed(1)) : 0 }
  const gap = Math.min(1.2, first / 3, (100 - first) / 3)
  return <section className="card chart-card split">
    <h2>服务商消费占比</h2>
    <div className="donut" onPointerLeave={() => setFocus(undefined)}>
      <svg viewBox="0 0 180 180" aria-hidden="true">
        <circle cx="90" cy="90" r="75" fill="none" stroke={spent ? 'transparent' : '#ecf0f7'} strokeWidth="20"/>
        {merchants.map(p => shares[p] > 0 &&
          <circle key={p} cx="90" cy="90" r="75" pathLength={100} transform="rotate(-90 90 90)" fill="none"
            stroke={colors[p]} strokeWidth={focus === p ? 24 : 20}
            strokeDasharray={`${shares[p] - gap} 100`} strokeDashoffset={-(p === 'A' ? gap / 2 : first + gap / 2)}
            onPointerEnter={() => setFocus(p)}/>)}
      </svg>
      <div>{focus ? '服务商 ' + focus : '累计消费'}<strong>{amount(focus ? a[`registered${focus}`] : spent)}</strong></div>
    </div>
    <div className="split-legend">{merchants.map(p =>
      <a href={'#records?provider=' + p} key={p} onPointerEnter={() => setFocus(p)} onPointerLeave={() => setFocus(undefined)}>
        <span><i style={{ background: colors[p] }}/>服务商 {p}</span>
        <strong>{amount(a[`registered${p}`])}</strong><span>{shares[p].toFixed(1)}%</span>
      </a>)}</div>
  </section>
}

export function PageHead({ title, children }: { title: string; children?: React.ReactNode }) {
  return <div className="row between page-head"><h1>{title}</h1><div className="row actions">{children}</div></div>
}

export function Overview({ app }: { app: Connected }) {
  const { ledger, live } = app
  const { calls, account } = ledger
  const pending = calls.filter(isPending)
  const open = account.gate === 'OPEN'
  const review = pending.length && (open || account.gate === 'PAUSED' || account.gate === 'CLOSING')
  const destination = review ? pending.length === 1 ? requestLink(pending[0].id) : '#records?pending=1' : '#vault'
  const prompt = account.phase === 'EMPTY' ? '金库尚未开通，请先连接本轮主钱包并授权入金。'
    : account.phase === 'CLOSED' ? '本轮已清退，可核对结算结果或重新开通金库。'
    : account.phase === 'FROZEN' ? '金库已冻结，请在金库管理查看挑战期和提款状态。'
    : account.gate === 'CLOSING' ? '正在关账，已停止新预留。'
    : account.gate === 'PAUSED' ? '两家服务商暂停接单，请核对未决请求和账目。'
    : !open ? '暂时无法核实可用额度，请检查网关和链上状态。' : ''
  return <>
    <PageHead title="结算概览">
      <Button disabled={!calls.length} onClick={() => exportCalls(calls, account)}><Download/>导出记录</Button>
      {open ? <Button kind="primary" onClick={() => location.hash = 'invoke'}><Plus/>{live ? '发起预留' : '发起调用'}</Button>
        : <Button kind="primary" onClick={() => location.hash = destination}>{review ? '处理请求' : '管理金库'}<ArrowRight/></Button>}
    </PageHead>
    {(!open || !!review) && <Info warn={!open}>{prompt}{!!review &&
      <a href={destination}>查看 {pending.length} 笔待处理请求</a>}</Info>}
    <Metrics ledger={ledger} live={live}/>
    <div className="charts">
      {live ? <Reconciliation ledger={ledger}/> : <Trend ledger={ledger}/>}
      <Split ledger={ledger}/>
    </div>
    <section className="card data-card">
      <div className="row between data-head"><h2>{live ? '最近请求' : '最近调用'}</h2>
        <a className="link" href="#records">查看全部 <ArrowRight size={15}/></a></div>
      <CallTable app={app} rows={calls.slice(0, 5)}/>
    </section>
  </>
}
