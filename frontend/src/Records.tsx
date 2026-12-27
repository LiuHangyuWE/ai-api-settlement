import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, Download, Search } from 'lucide-react'
import { amount, dateTime, isPending, status, validId } from './model.mts'
import type { Entry } from './model.mts'
import type { Connected } from './usePlatform.tsx'
import { message, parseConfirmation } from './gateway.mts'
import { Badge, Button, CopyButton, Details, Empty, exportCalls, Info, Modal, Provider, Select } from './ui.tsx'

function RemoteActions({ app, row }: { app: Connected; row: Entry }) {
  const { ledger, send, busy, notify } = app
  const [confirming, setConfirming] = useState(false)
  const [input, setInput] = useState('')
  if (row.state === 'REJECTED') return <Info warn>{row.rejection}。再次申请请更换请求编号。</Info>
  const canSign = row.provider && ledger.account.phase === 'ACTIVE'
    && ['RESERVED', 'AWAITING_SIGNATURE'].includes(row.state)
  async function confirm() {
    try {
      const data = parseConfirmation(input, ledger, row)
      if (await send({ type: 'confirm', row, data })) setInput('')
    } catch (e) { notify(message(e), true) }
  }
  return <>
    {!row.provider && <Info>外部编号仅返回回执状态与摘要，其他字段无法核实。</Info>}
    {canSign && confirming && <label>已签名的 Confirmation
      <textarea autoFocus rows={6} value={input} onChange={e => setInput(e.target.value)}
        placeholder={'{"fee":"4500","ticket":{"voucher":{…},"signature":"0x…"}}'} />
    </label>}
    {row.state === 'RESERVED' && canSign && !confirming && <Info warn>仅在服务商已交付且用户拒绝签认时报告拒签。预留会保留，两家都会暂停新单。</Info>}
    {row.state === 'UNKNOWN' && row.provider && <Info>请先查询回执。确认网关未收到请求后，可按原编号和原参数重试。</Info>}
    <div className="row actions end">
      <Button disabled={busy} onClick={() => send({ type: 'lookup', row })}>查询回执</Button>
      {row.state === 'UNKNOWN' && row.provider && <Button disabled={busy} onClick={() => send({ type: 'reserve', row })}>原号重试</Button>}
      {canSign && row.state === 'RESERVED' && !confirming &&
        <Button disabled={busy} onClick={() => send({ type: 'refuse', row })}>报告拒签</Button>}
      {canSign && <Button kind="primary" disabled={busy} onClick={() => confirming ? confirm() : setConfirming(true)}>
        {confirming ? '提交确认' : '导入签票'}</Button>}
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

export function CallTable({ app, rows }: { app: Connected; rows: Entry[] }) {
  const [selected, setSelected] = useState<string>()
  const { ledger, live } = app
  const row = ledger.calls.find(r => r.id === selected)
  if (!rows.length) return <Empty>暂无匹配的记录</Empty>
  return <>
    <div className="table-wrap calls">
      <table><thead><tr>
        <th>请求编号</th><th>服务商</th><th>{live ? '记录时间' : '调用时间'}</th>
        <th>{live ? '预留上限' : '用量'}</th><th>费用 (Token)</th><th>状态</th><th>操作</th>
      </tr></thead>
      <tbody>{rows.map(r => <tr key={r.id} onClick={() => setSelected(r.id)}>
        <td><span className="request-id" title={r.id}>{r.id}</span><CopyButton value={r.id}/></td>
        <td><Provider id={r.provider}/></td><td className="dim">{dateTime(r.at)}</td>
        <td>{live ? amount(r.limit) : r.units}</td><td className="strong">{amount(r.fee)}</td>
        <td><Badge text={status(r, ledger.account)}/></td>
        <td><button className="link" onClick={() => setSelected(r.id)}>详情</button></td>
      </tr>)}</tbody></table>
    </div>
    {row && <CallDetail app={app} row={row} close={() => setSelected(undefined)}/>}
  </>
}

export function Records({ app }: { app: Connected }) {
  const { ledger, live, busy } = app
  const { calls, account } = ledger
  const [query, setQuery] = useState('')
  const [provider, setProvider] = useState('')
  const [filter, setFilter] = useState('')
  const [page, setPage] = useState(0)
  const states = [...new Set(calls.map(r => status(r, account)))]
  const rows = calls.filter(r => (!provider || provider === r.provider)
    && (!filter || filter === status(r, account)) && r.id.toLowerCase().includes(query.trim().toLowerCase()))
  const pages = Math.max(1, Math.ceil(rows.length / 10))
  useEffect(() => { setPage(0) }, [query, provider, filter])
  useEffect(() => {
    if (filter && !states.includes(filter)) setFilter('')
    if (page >= pages) setPage(pages - 1)
  }, [calls, account, page, pages])
  async function lookup() {
    const id = query.trim()
    if (!validId(id)) return app.notify('请输入完整请求编号', true)
    const row = calls.find(r => r.id === id) ?? { id, state: 'UNKNOWN' }
    if (await app.send({ type: 'lookup', row })) { setFilter(''); setProvider('') }
  }
  return <>
    <div className="row between page-head"><h1>调用记录</h1>
      <Button disabled={!rows.length} onClick={() => exportCalls(rows, account)}><Download/>导出记录</Button>
    </div>
    {live && <Info>仅列出本浏览器本轮记录。输入完整请求编号可向网关查询回执，点击详情可更新状态或提交签票。</Info>}
    <section className="card data-card">
      <div className="row filters">
        <div className="search"><Search size={17}/><input type="search" aria-label="搜索请求编号" placeholder="搜索请求编号"
          value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (live && e.key === 'Enter') lookup() }}/></div>
        {live && <Button disabled={busy} onClick={lookup}>查询网关</Button>}
        <Select aria-label="按服务商筛选" value={provider} onChange={e => setProvider(e.target.value)}>
          <option value="">全部服务商</option><option value="A">服务商 A</option><option value="B">服务商 B</option>
        </Select>
        <Select aria-label="按状态筛选" value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="">全部状态</option>{states.map(s => <option key={s}>{s}</option>)}
        </Select>
      </div>
      <CallTable rows={rows.slice(page * 10, page * 10 + 10)} app={app}/>
      <div className="row between pagination"><span>共 {rows.length} 条记录</span>
        <div className="row"><Button aria-label="上一页" disabled={!page} onClick={() => setPage(page - 1)}><ChevronLeft/></Button>
          {page + 1} / {pages}
          <Button aria-label="下一页" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}><ChevronRight/></Button>
        </div>
      </div>
    </section>
  </>
}
