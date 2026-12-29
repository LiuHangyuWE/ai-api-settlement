import { useState } from 'react'
import { ChevronLeft, ChevronRight, Download, RefreshCw, RotateCcw, Search } from 'lucide-react'
import type { Cloud, Statement } from './accountTypes.mts'
import type { Merchant } from './model.mts'
import { dateTime, short } from './model.mts'
import { Badge, Button, CopyButton, Details, download, Empty, Provider, Select } from './ui.tsx'
import {
  billCsvName, buildBillCsv, callStatus, emptyBillFilters, emptyCallFilters, filterBillCalls,
  filterBills, formatToken, paginate, phaseLabel, sourceLabels, summarizeBill, summarizeCalls,
  syncStatusInfo,
} from './bills.mts'
import type { BillFilters, CallFilters } from './bills.mts'
import './history.css'

const BILL_PAGE_SIZE = 6
const CALL_PAGE_SIZE = 8

function BillDetail({ bill }: { bill: Statement }) {
  const [callFilters, setCallFilters] = useState<CallFilters>(emptyCallFilters)
  const [callPage, setCallPage] = useState(0)
  const summary = summarizeBill(bill)
  const filteredCalls = filterBillCalls(bill.calls, callFilters)
  const filteredSummary = summarizeCalls(filteredCalls)
  const pagedCalls = paginate(filteredCalls, callPage, CALL_PAGE_SIZE)
  const hasCallFilter = Boolean(callFilters.provider || callFilters.from || callFilters.to)
  const dateInverted = Boolean(callFilters.from && callFilters.to && callFilters.from > callFilters.to)
  const transfers = [...bill.transfers].sort((a, b) => b.at - a.at)
  const localNote = summary.calls.feeCount
    ? `仅计 ${summary.calls.feeCount} 笔已确认请求` + (summary.calls.missingFeeCount ? `，另 ${summary.calls.missingFeeCount} 笔缺费用` : '')
    : '暂无可核实的费用'
  const updateCalls = (patch: Partial<CallFilters>) => { setCallFilters(prev => ({ ...prev, ...patch })); setCallPage(0) }

  return <div className="stack history-detail">
    <section className="card section stack">
      <div className="row between history-detail-head">
        <div className="history-title-group">
          <div className="row history-tags"><span className="history-source">{sourceLabels[bill.source]}{bill.imported && ' · 访客副本'}</span><Badge text={phaseLabel(bill.phase)}/></div>
          <h2>{bill.runId} · 第 {bill.epoch} 轮</h2>
          <span className="muted">{bill.device} · 截至 {dateTime(bill.updatedAt, true)}</span>
        </div>
        <Button kind="primary" onClick={() => download(billCsvName(bill), buildBillCsv(bill), 'text/csv;charset=utf-8')}><Download/>导出 CSV</Button>
      </div>
      <div className="history-kpis">
        <div className="history-kpi"><span className="muted">账户已登记</span><strong>{formatToken(summary.registeredTotal)}</strong><small>本轮累计 · Token</small></div>
        <div className="history-kpi"><span className="muted">账户已结算</span><strong>{formatToken(summary.settledTotal)}</strong><small>本轮累计 · Token</small></div>
        <div className="history-kpi"><span className="muted">退款金额</span><strong>{formatToken(summary.refund)}</strong><small>{summary.refund === null ? '暂无退款数据' : '本轮退回 · Token'}</small></div>
        <div className="history-kpi history-kpi-local"><span className="muted">明细已确认费用</span><strong>{formatToken(summary.calls.feeTotal)}</strong><small>{localNote}</small></div>
      </div>
      <div className="history-providers">
        {summary.providers.map(item => <div className="history-provider" key={item.provider}>
          <Provider id={item.provider}/>
          <dl className="details history-provider-dl">
            <div><dt>账户已登记</dt><dd>{formatToken(item.registered)} Token</dd></div>
            <div><dt>账户已结算</dt><dd>{formatToken(item.settled)} Token</dd></div>
            <div><dt>明细已确认</dt><dd>{formatToken(item.callFee)} Token（{item.feeCount} 笔）</dd></div>
          </dl>
        </div>)}
      </div>
      <details className="history-meta">
        <summary>部署与地址</summary>
        <Details fields={[
          ['运行编号', <span className="history-code">{bill.runId}<CopyButton value={bill.runId}/></span>],
          ['链 ID', bill.chainId],
          ['用户地址', <span title={bill.user}>{short(bill.user)}<CopyButton value={bill.user}/></span>],
          ['金库地址', <span title={bill.vault}>{short(bill.vault)}<CopyButton value={bill.vault}/></span>],
        ]}/>
      </details>
    </section>
    <section className="card data-card">
      <div className="row between data-head history-section-head">
        <h2>调用明细</h2><span className="muted">共 {filteredSummary.total} 笔，已确认费用 {formatToken(filteredSummary.feeTotal)} Token</span>
      </div>
      <div className="row filters history-call-filters">
        <Select aria-label="按服务商筛选调用" value={callFilters.provider} onChange={e => updateCalls({ provider: e.target.value as '' | Merchant })}>
          <option value="">全部服务商</option><option value="A">服务商 A</option><option value="B">服务商 B</option>
        </Select>
        <div className="history-dates">
          <input type="date" aria-label="起始日期" value={callFilters.from} max={callFilters.to || undefined} onChange={e => updateCalls({ from: e.target.value })}/>
          <span className="muted">至</span>
          <input type="date" aria-label="截止日期" value={callFilters.to} min={callFilters.from || undefined} onChange={e => updateCalls({ to: e.target.value })}/>
        </div>
        <Button disabled={!hasCallFilter} onClick={() => updateCalls(emptyCallFilters())}><RotateCcw size={15}/>清空</Button>
      </div>
      {!pagedCalls.items.length ? <Empty>
        <span>{!bill.calls.length ? '该快照未记录本地调用明细' : dateInverted ? '起始日期晚于截止日期，暂无匹配调用' : '当前筛选条件下暂无调用记录'}</span>
        {hasCallFilter && <Button onClick={() => updateCalls(emptyCallFilters())}>清空筛选</Button>}
      </Empty> : <div className="table-wrap history-calls">
        <table><thead><tr><th>请求编号</th><th>记录日期</th><th>服务商</th><th>状态</th><th>费用 (Token)</th></tr></thead>
        <tbody>{pagedCalls.items.map((row, idx) => <tr key={`${row.id}-${idx}`}>
          <td><span className="history-id-cell"><span className="request-id" title={row.id}>{row.id}</span><CopyButton value={row.id}/></span></td>
          <td className="dim">{dateTime(row.at, true)}</td><td><Provider id={row.provider}/></td>
          <td><Badge text={callStatus(row, bill)}/></td><td className="strong">{formatToken(row.fee)}</td>
        </tr>)}</tbody></table>
      </div>}
      <div className="row between pagination">
        <span>共 {filteredCalls.length} 条记录</span>
        <div className="row">
          <Button aria-label="调用上一页" disabled={!pagedCalls.page} onClick={() => setCallPage(pagedCalls.page - 1)}><ChevronLeft/></Button>
          {pagedCalls.page + 1} / {pagedCalls.pages}
          <Button aria-label="调用下一页" disabled={pagedCalls.page + 1 >= pagedCalls.pages} onClick={() => setCallPage(pagedCalls.page + 1)}><ChevronRight/></Button>
        </div>
      </div>
    </section>
    {transfers.length > 0 && <section className="card data-card">
      <div className="row between data-head history-section-head">
        <h2>演示结算明细</h2><span className="muted">共 {summary.transfers.count} 笔，合计 {formatToken(summary.transfers.total)} Token</span>
      </div>
      <div className="table-wrap history-transfers">
        <table><thead><tr><th>结算时间</th><th>服务商</th><th>实结金额 (Token)</th></tr></thead>
        <tbody>{transfers.map((item, idx) => <tr key={`${item.provider}-${item.at}-${idx}`}>
          <td className="dim">{dateTime(item.at, true)}</td><td><Provider id={item.provider}/></td><td className="strong">{formatToken(item.amount)}</td>
        </tr>)}</tbody></table>
      </div>
    </section>}
  </div>
}

export function History({ bills, cloud }: { bills: Statement[]; cloud: Cloud }) {
  const [filters, setFilters] = useState<BillFilters>(emptyBillFilters)
  const [page, setPage] = useState(0)
  const [selectedId, setSelectedId] = useState('')
  const filtered = filterBills(bills, filters)
  const paged = paginate(filtered, page, BILL_PAGE_SIZE)
  const activeBill = paged.items.find(b => b.id === selectedId) ?? paged.items[0]
  const hasFilter = Boolean(filters.source || filters.query.trim())
  const sync = syncStatusInfo(cloud)
  const syncBusy = cloud.syncing || cloud.busy
  const updateFilters = (patch: Partial<BillFilters>) => { setFilters(prev => ({ ...prev, ...patch })); setPage(0) }

  return <>
    <div className="row between page-head history-head">
      <h1>历史账单</h1>
      <div className="row actions">
        {sync.canSync && <Button disabled={syncBusy} onClick={() => void cloud.sync()}><RefreshCw className={cloud.syncing ? 'spin' : ''}/>立即同步</Button>}
        <a className="btn" href="#account">{cloud.user ? '账户与同步' : '登录并同步'}<ChevronRight size={15}/></a>
      </div>
    </div>
    <section className={'card history-sync' + (sync.warn ? ' history-sync-warn' : '')}>
      <div className="row history-sync-main">
        <span className="history-sync-tag">{sync.badge}</span><strong>{sync.title}</strong><span className="muted">{sync.detail}</span>
      </div>
    </section>
    <p className="muted">每张账单记录一台设备在该轮看到的数据。网关明细可能不全，请按设备分别核对，同一轮的累计金额请勿相加。</p>
    {!bills.length ? <section className="card section"><Empty>
      <span>暂无本地或已同步的历史账单</span>
      <span className="muted">{cloud.user ? '可点击立即同步拉取其他设备账单，或在本机使用后自动留存' : '登录账户可同步其他设备账单，本机调用记录也会自动留存'}</span>
      <div className="row actions">
        {sync.canSync && <Button kind="primary" disabled={syncBusy} onClick={() => void cloud.sync()}><RefreshCw/>立即同步</Button>}
        <a className="btn" href="#account">前往账户</a>
      </div>
    </Empty></section> : <div className="history-layout">
      <section className="card data-card history-list-card">
        <div className="history-list-filters">
          <div className="search"><Search size={16}/><input type="search" aria-label="搜索运行编号或设备" placeholder="搜编号、轮次或设备" value={filters.query} onChange={e => updateFilters({ query: e.target.value })}/></div>
          <div className="row history-filter-row">
            <Select aria-label="筛选来源" value={filters.source} onChange={e => updateFilters({ source: e.target.value as BillFilters['source'] })}>
              <option value="">全部来源</option><option value="demo">演示</option><option value="fixture">样例网关</option><option value="gateway">本机网关</option>
            </Select>
            {hasFilter && <Button onClick={() => updateFilters(emptyBillFilters())}><RotateCcw size={14}/>清空</Button>}
          </div>
        </div>
        {!paged.items.length ? <Empty><span>没有符合条件的账单快照</span></Empty> : <div className="history-list" aria-label="历史账单列表">
          {paged.items.map(bill => <button type="button" key={bill.id} aria-pressed={activeBill?.id === bill.id} className="history-item" onClick={() => setSelectedId(bill.id)}>
            <div className="row between history-item-top"><span className="history-source">{sourceLabels[bill.source]}{bill.imported && ' · 访客副本'}</span><Badge text={phaseLabel(bill.phase)}/></div>
            <strong className="history-item-title">{bill.runId} · 第 {bill.epoch} 轮</strong>
            <div className="row between muted history-item-sub"><span>{bill.device || '未知设备'}</span><span>{bill.calls.length} 笔调用</span></div>
            <div className="muted history-item-time">截至 {dateTime(bill.updatedAt, true)}</div>
          </button>)}
        </div>}
        <div className="row between pagination">
          <span>共 {filtered.length} 张</span>
          <div className="row">
            <Button aria-label="账单上一页" disabled={!paged.page} onClick={() => setPage(paged.page - 1)}><ChevronLeft/></Button>
            {paged.page + 1} / {paged.pages}
            <Button aria-label="账单下一页" disabled={paged.page + 1 >= paged.pages} onClick={() => setPage(paged.page + 1)}><ChevronRight/></Button>
          </div>
        </div>
      </section>
      {activeBill && <BillDetail key={activeBill.id} bill={activeBill}/>}
    </div>}
  </>
}
