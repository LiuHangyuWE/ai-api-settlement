import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, Download, RotateCcw, Search, X } from 'lucide-react'
import { amount, dateTime, isPending, status, validId } from './model.mts'
import type { Entry, Merchant } from './model.mts'
import type { Connected } from './usePlatform.tsx'
import { Badge, Button, CopyButton, Details, Empty, exportCalls, Info, Modal, Provider, Select } from './ui.tsx'
import {
  canRetryReservation, emptyFilters, filterCalls, formatRecordsHash, hasActiveFilters,
  inspectConfirmation, isRecordsHash, paginateCalls, parseRecordsHash, resolveRouteId, summarizeCalls,
} from './records.mts'
import type { RecordRouteState, RecordFilters } from './records.mts'
import fixture from '../../testing/v1.json' with { type: 'json' }
import './records.css'

type RemoteAction = 'idle' | 'refuse' | 'confirm'

function RemoteActions({ app, row }: { app: Connected; row: Entry }) {
  const { ledger, send, busy } = app
  const [action, setAction] = useState<RemoteAction>('idle')
  const [input, setInput] = useState('')

  useEffect(() => {
    setAction('idle')
    setInput('')
  }, [row.id, row.state, ledger.account.phase])

  if (row.state === 'REJECTED') return <Info warn>{row.rejection}。再次申请请更换请求编号。</Info>

  const canSign = Boolean(row.provider && ledger.account.phase === 'ACTIVE'
    && ['RESERVED', 'AWAITING_SIGNATURE'].includes(row.state))
  const retryable = canRetryReservation(row) && ledger.account.gate === 'OPEN'
  const checkResult = action === 'confirm' ? inspectConfirmation(input, ledger, row) : null

  async function submitConfirm() {
    if (!checkResult || checkResult.state !== 'ready') return
    if (await send({ type: 'confirm', row, data: checkResult.data })) {
      setInput('')
      setAction('idle')
    }
  }

  async function submitRefuse() {
    if (await send({ type: 'refuse', row })) setAction('idle')
  }

  function closePanel() {
    setInput('')
    setAction('idle')
  }

  return <>
    {!row.provider && <Info>外部编号仅返回回执状态与摘要，其他字段无法核实。</Info>}
    {canSign && action === 'confirm' && <>
      {ledger.manifest.runId === fixture.manifest.runId && row.id === fixture.reservation.requestId &&
        <Button onClick={() => setInput(JSON.stringify({ fee: '4500', ticket: fixture.a45 }, null, 2))}>填入样例签票</Button>}
      <label>已签名的 Confirmation
        <textarea autoFocus rows={6} spellCheck={false} autoComplete="off" value={input}
          onChange={e => setInput(e.target.value)}
          placeholder={'{"fee":"4500","ticket":{"voucher":{…},"signature":"0x…"}}'} />
      </label>
      <div aria-live="polite">
        {checkResult?.state === 'empty' &&
          <p className="records-check-note">粘贴外部签好的确认 JSON 后会先校验字段并预览关键金额。签名仅用于本次提交，不会写入地址栏或本地存储。</p>}
        {checkResult?.state === 'invalid' &&
          <p className="error records-check-error" role="alert">{checkResult.error}</p>}
        {checkResult?.state === 'ready' && <div className="records-preview">
          <div className="records-preview-title">字段已核对，提交后由网关验签</div>
          <dl className="details records-preview-list">
            <div><dt>本次费用</dt><dd>{amount(checkResult.preview.fee)} Token</dd></div>
            <div><dt>预留上限</dt><dd>{amount(checkResult.preview.limit)} Token</dd></div>
            <div><dt>预计释放</dt><dd>{amount(checkResult.preview.release)} Token</dd></div>
            <div><dt>票号</dt><dd>{checkResult.preview.nonce}</dd></div>
            <div><dt>票面累计</dt><dd>{amount(checkResult.preview.cumulativeAmount)} Token</dd></div>
          </dl>
          {!checkResult.preview.deltaMatches && <Info warn>
            当前已登记累计 {amount(checkResult.preview.registeredBefore)} Token，加上本次费用为 {amount(checkResult.preview.expectedCumulative)} Token，与票面累计不一致，请确认是否重复提交或快照尚未刷新。
          </Info>}
        </div>}
      </div>
    </>}
    {canSign && row.state === 'RESERVED' && action === 'refuse' && <Info warn>
      确认报告拒签后，预留上限 {amount(row.limit)} Token 会继续占用，两家服务商都会暂停新单。请确认服务商已交付且用户拒绝签认。
    </Info>}
    {canSign && row.state === 'RESERVED' && action === 'idle' &&
      <Info warn>仅在服务商已交付且用户拒绝签认时报告拒签。预留会保留，两家都会暂停新单。</Info>}
    {ledger.account.phase === 'CLOSED' && isPending(row) && <Info>
      本轮已清退。请按原编号查询最终回执，无法补签或重试。
    </Info>}
    {ledger.account.phase === 'ACTIVE' && row.state === 'UNKNOWN' && row.provider && <Info>
      {retryable
        ? '已确认网关未找到该请求，现在可按原编号和原参数重试。'
        : '请先点击查询回执，确认网关返回未找到记录后再按原编号重试。'}
    </Info>}
    <div className="row actions end">
      {action === 'idle' && <>
        <Button disabled={busy} onClick={() => send({ type: 'lookup', row })}>查询回执</Button>
        {ledger.account.phase === 'ACTIVE' && row.state === 'UNKNOWN' && row.provider &&
          <Button disabled={busy || !retryable} onClick={() => { if (retryable) void send({ type: 'reserve', row }) }}>原号重试</Button>}
        {canSign && row.state === 'RESERVED' &&
          <Button disabled={busy} onClick={() => setAction('refuse')}>报告拒签</Button>}
        {canSign && <Button kind="primary" disabled={busy} onClick={() => setAction('confirm')}>导入签票</Button>}
      </>}
      {action === 'refuse' && <>
        <Button disabled={busy} onClick={closePanel}>取消</Button>
        <Button kind="records-danger" disabled={busy} onClick={submitRefuse}>确认报告拒签</Button>
      </>}
      {action === 'confirm' && <>
        <Button disabled={busy} onClick={closePanel}>取消</Button>
        <Button kind="primary" disabled={busy || checkResult?.state !== 'ready'} onClick={submitConfirm}>提交确认</Button>
      </>}
    </div>
  </>
}

function CallDetail({ app, row, close }: { app: Connected; row: Entry; close: () => void }) {
  const { account, manifest } = app.ledger
  const recoverable = !app.live && isPending(row) && account.phase === 'ACTIVE'
  return <Modal title="请求详情" onClose={close}>
    <Details fields={[
      ['请求编号', <>{row.id}<CopyButton value={row.id}/></>],
      ['状态', <Badge text={status(row, account)}/>],
      ['记录时间', dateTime(row.at, true)], ['服务商', <Provider id={row.provider}/>],
      ...row.provider ? [['服务商地址', manifest[`provider${row.provider}`]] as [string, string]] : [],
      ['预留上限', amount(row.limit)], ['用量', row.units ?? '—'], ['单价', amount(row.unitPrice)],
      ['费用 (Token)', amount(row.fee)], ['票号', row.nonce ?? '—'], ['累计金额', amount(row.cumulative)],
      ...row.digest ? [['网关摘要', row.digest] as [string, string]] : [],
    ]}/>
    {recoverable && <div className="row end">
      <Button kind="primary" onClick={() => {
        if (app.act({ type: 'recover', id: row.id }, '已核对原请求并确认收票')) close()
      }}>{row.state === 'VERIFYING' ? '核对回执' : '补签并确认'}</Button>
    </div>}
    {app.live && <RemoteActions app={app} row={row}/>}
  </Modal>
}

function CallList({ app, rows, onSelect, emptyText = '暂无匹配的记录', onClear }: {
  app: Connected
  rows: Entry[]
  onSelect: (id: string) => void
  emptyText?: string
  onClear?: () => void
}) {
  const { ledger, live } = app
  if (!rows.length) {
    return <Empty>
      <span>{emptyText}</span>
      {onClear && <Button kind="records-empty-action" onClick={onClear}>清空筛选</Button>}
    </Empty>
  }
  return <div className="table-wrap calls">
    <table><thead><tr>
      <th>请求编号</th><th>服务商</th><th>{live ? '记录时间' : '调用时间'}</th>
      <th>{live ? '预留上限' : '用量'}</th><th>费用 (Token)</th><th>状态</th><th>操作</th>
    </tr></thead>
    <tbody>{rows.map(r => <tr key={r.id} onClick={() => onSelect(r.id)}>
      <td><span className="request-id" title={r.id}>{r.id}</span><CopyButton value={r.id}/></td>
      <td><Provider id={r.provider}/></td><td className="dim">{dateTime(r.at)}</td>
      <td>{live ? amount(r.limit) : r.units}</td><td className="strong">{amount(r.fee)}</td>
      <td><Badge text={status(r, ledger.account)}/></td>
      <td><button type="button" className="link" onClick={e => { e.stopPropagation(); onSelect(r.id) }}>详情</button></td>
    </tr>)}</tbody></table>
  </div>
}

export function CallTable({ app, rows }: { app: Connected; rows: Entry[] }) {
  const [selected, setSelected] = useState<string>()
  const row = app.ledger.calls.find(r => r.id === selected)
  return <>
    <CallList app={app} rows={rows} onSelect={setSelected}/>
    {row && <CallDetail app={app} row={row} close={() => setSelected(undefined)}/>}
  </>
}

export function Records({ app }: { app: Connected }) {
  const { ledger, live, busy } = app
  const { calls, account } = ledger
  const [view, setView] = useState<RecordRouteState>(() => parseRecordsHash(location.hash))
  useEffect(() => {
    function onHashChange() {
      if (isRecordsHash(location.hash)) setView(parseRecordsHash(location.hash))
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  const states = [...new Set(calls.map(r => status(r, account)))]
  const activeFilters = states.includes(view.filters.status) ? view.filters : { ...view.filters, status: '' }
  const rows = filterCalls(calls, account, activeFilters)
  const summary = summarizeCalls(rows)
  const totalPending = calls.filter(isPending).length
  const { page: currentPage, pages, items: pageRows } = paginateCalls(rows, view.page)
  const target = resolveRouteId(calls, view.id)
  const detailRow = target.kind === 'found' ? target.row : undefined
  const missingId = target.kind === 'missing' ? target.id : undefined
  const filtered = hasActiveFilters(activeFilters)
  const dateInverted = activeFilters.from && activeFilters.to && activeFilters.from > activeFilters.to
  const hash = formatRecordsHash({ filters: activeFilters, page: currentPage, id: view.id })
  useEffect(() => {
    if (isRecordsHash(location.hash) && location.hash !== hash) history.replaceState(history.state, '', hash)
  }, [hash, view])

  function updateFilters(patch: Partial<RecordFilters>) {
    setView({ filters: { ...activeFilters, ...patch }, page: 0 })
  }
  const clearFilters = () => updateFilters(emptyFilters())
  const changeStatus = (status: string) => updateFilters({ status, pending: false })
  const togglePending = () => updateFilters({ pending: !activeFilters.pending, status: '' })
  const changePage = (page: number) => setView({ filters: activeFilters, page })
  const openDetail = (id?: string) => setView({ filters: activeFilters, page: currentPage, id })
  const closeDetail = () => openDetail()
  async function lookup(id: string) {
    if (!validId(id)) return app.notify('请输入完整请求编号', true)
    const row = calls.find(r => r.id === id) ?? { id, state: 'UNKNOWN' }
    if (await app.send({ type: 'lookup', row })) setView({ filters: { ...emptyFilters(), query: id }, page: 0, id })
  }
  const lookupQuery = () => lookup(activeFilters.query.trim())
  const missingValid = Boolean(missingId && validId(missingId))
  const feeNote = summary.total === summary.verifiedCount ? ''
    : summary.verifiedCount ? `仅合计 ${summary.verifiedCount} 笔金额已知且回执已确认的请求`
    : '暂无金额可核实的已确认请求'
  return <>
    <div className="row between page-head"><h1>调用记录</h1>
      <Button disabled={!rows.length} onClick={() => exportCalls(rows, account)}><Download/>导出记录</Button>
    </div>
    {live && <Info>仅列出本浏览器本轮记录。输入完整请求编号可向网关查询回执，点击详情可更新状态或提交签票。</Info>}
    {missingId && <Info warn>
      <div className="records-missing-body">
        <span>{live
          ? missingValid
            ? `本轮本地暂无请求 ${missingId}，可手动向网关查询回执。`
            : `请求编号 ${missingId} 格式无效，无法向网关查询。`
          : `本轮本地暂无请求 ${missingId}。`}
        </span>
        <div className="records-missing-actions">
          {live && missingValid && <Button disabled={busy} onClick={() => lookup(missingId)}>查询网关</Button>}
          <Button onClick={closeDetail}><X size={14}/>关闭</Button>
        </div>
      </div>
    </Info>}
    <section className="card data-card">
      <div className="row filters records-filters">
        <div className="records-search-group">
          <div className="search"><Search size={17}/><input type="search" maxLength={64} aria-label="搜索请求编号" placeholder="搜索请求编号"
            value={activeFilters.query} onChange={e => updateFilters({ query: e.target.value })}
            onKeyDown={e => { if (live && e.key === 'Enter') void lookupQuery() }}/></div>
          {live && <Button disabled={busy} onClick={lookupQuery}>查询网关</Button>}
        </div>
        <Select aria-label="按服务商筛选" value={activeFilters.provider}
          onChange={e => updateFilters({ provider: e.target.value as '' | Merchant })}>
          <option value="">全部服务商</option><option value="A">服务商 A</option><option value="B">服务商 B</option>
        </Select>
        <Select aria-label="按状态筛选" value={activeFilters.status}
          onChange={e => changeStatus(e.target.value)}>
          <option value="">全部状态</option>{states.map(s => <option key={s}>{s}</option>)}
        </Select>
        <div className="records-dates">
          <span>日期</span>
          <input type="date" aria-label="起始日期" value={activeFilters.from} max={activeFilters.to || undefined}
            onChange={e => updateFilters({ from: e.target.value })}/>
          <span>至</span>
          <input type="date" aria-label="截止日期" value={activeFilters.to} min={activeFilters.from || undefined}
            onChange={e => updateFilters({ to: e.target.value })}/>
        </div>
        <Button kind="records-toggle" aria-pressed={activeFilters.pending} onClick={togglePending}>
          待处理{totalPending > 0 && <span className="records-count">{totalPending}</span>}
        </Button>
        <Button kind="records-clear" disabled={!filtered} onClick={clearFilters}>
          <RotateCcw size={15}/>清空筛选
        </Button>
      </div>
      <div className="records-summary" aria-label="筛选摘要">
        <div className="records-stats">
          <span>共<strong>{summary.total}</strong> 条</span>
          <span>已确认费用<strong>{amount(summary.verifiedCount ? summary.verifiedFee : null)}</strong> Token</span>
          <span>待处理<strong className={summary.pending > 0 ? 'records-pending-num' : ''}>{summary.pending}</strong> 条</span>
        </div>
        {feeNote && <span className="records-note">{feeNote}</span>}
      </div>
      <CallList
        app={app}
        rows={pageRows}
        onSelect={openDetail}
        emptyText={dateInverted ? '起始日期晚于截止日期，暂无匹配的记录' : '暂无匹配的记录'}
        onClear={filtered ? clearFilters : undefined}
      />
      <div className="row between pagination"><span>共 {rows.length} 条记录</span>
        <div className="row"><Button aria-label="上一页" disabled={!currentPage} onClick={() => changePage(currentPage - 1)}><ChevronLeft/></Button>
          {currentPage + 1} / {pages}
          <Button aria-label="下一页" disabled={currentPage + 1 >= pages} onClick={() => changePage(currentPage + 1)}><ChevronRight/></Button>
        </div>
      </div>
    </section>
    {detailRow && <CallDetail key={detailRow.id} app={app} row={detailRow} close={closeDetail}/>}
  </>
}
