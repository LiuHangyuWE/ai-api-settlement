import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { Check, ChevronDown, CircleAlert, Copy, Inbox, X } from 'lucide-react'
import type { Account } from '../../protocol/v1.ts'
import type { Entry, Merchant } from './model.mts'
import { amount, dateTime, status } from './model.mts'

export function Button({ children, kind = '', ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { kind?: string }) {
  return <button type="button" className={'btn ' + kind} {...props}>{children}</button>
}

export function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    document.body.classList.add('modal-open')
    return () => {
      el.close()
      document.body.classList.remove('modal-open')
    }
  }, [])
  return <dialog ref={dialog} aria-label={title} onCancel={onClose}
    onClick={event => { if (event.target === dialog.current) onClose() }}>
    <div className="modal-body">
      <div className="row between"><h2>{title}</h2>
        <button className="icon-btn" aria-label="关闭" onClick={onClose}><X /></button>
      </div>
      {children}
    </div>
  </dialog>
}

export function Select({ children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <div className="select"><select {...props}>{children}</select><ChevronDown size={15} /></div>
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty"><Inbox size={30} />{children}</div>
}

export function Info({ children, warn = false }: { children: ReactNode; warn?: boolean }) {
  return <div className={'info' + (warn ? ' warn' : '')}><CircleAlert size={16}/><div>{children}</div></div>
}

export function CopyButton({ value }: { value: string }) {
  const ref = useRef<HTMLButtonElement>(null)
  return <button type="button" ref={ref} aria-label="复制" title="复制" className="copy"
    onClick={async e => {
      e.stopPropagation()
      try {
        await navigator.clipboard.writeText(value)
        ref.current?.classList.add('copied')
        setTimeout(() => ref.current?.classList.remove('copied'), 1800)
      } catch { window.prompt('请手动复制', value) }
    }}><Copy size={14} /><Check size={14} /></button>
}

export function Provider({ id }: { id?: Merchant }) {
  if (!id) return <>—</>
  return <span className="provider">
    <svg width="23" height="23" viewBox="0 0 24 24" aria-hidden="true">
      {id === 'A' ? <>
        <rect width="24" height="24" rx="7" fill="#edf2ff"/>
        <path fill="#315ffd" d="M11.2 4.8a1 1 0 0 1 1.7 0l7.3 13h-4.1l-4-7.2L8 17.8H3.9Z"/>
        <path fill="#719cff" d="m12.1 13.7 2.2 4.1H9.8Z"/>
      </> : <>
        <rect width="24" height="24" rx="7" fill="#def8f3"/>
        <path fill="#06b294" d="m5 7 6.6-3.5 7.5 4.1-3.6 2L12 7.7 8.6 9.5v4L5 15.4Zm14 10-6.6 3.5-7.5-4.1 3.6-2 3.5 1.9 3.4-1.8v-4L19 8.6Z"/>
        <path fill="#37d6bc" d="m12 9 2.7 1.5v3L12 15l-2.7-1.5v-3Z"/>
      </>}
    </svg>服务商 {id}
  </span>
}

export const gateNames: Record<Account['gate'], string> = {
  OPEN: '正常接单', PAUSED: '暂停接单', CLOSING: '关账中', FROZEN: '已冻结', CLOSED: '已清退', UNAVAILABLE: '不可用',
}

export function Badge({ text }: { text: string }) {
  const color = ['已结算', '正常接单', '已登记', '已完成'].includes(text) ? 'green'
    : ['已预留', '已冻结'].includes(text) ? 'blue'
      : ['已过期', '已清退', '不可用'].includes(text) ? 'gray' : 'orange'
  return <span className={'badge ' + color}>{text}</span>
}

export function Details({ fields }: { fields: [string, ReactNode][] }) {
  return <dl className="details">{fields.map(([key, value]) =>
    <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
}

export function download(name: string, content: string, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([content], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function exportCalls(calls: Entry[], a: Account) {
  const rows = [
    ['运行编号', '轮次', '请求编号', '服务商', '记录时间', '用量', '单价', '预留上限', '费用', '票号', '状态', '网关摘要'],
    ...calls.map(r => [a.runId, a.epoch, r.id, r.provider, dateTime(r.at, true), r.units,
      amount(r.unitPrice), amount(r.limit), amount(r.fee), r.nonce, status(r, a), r.digest]),
  ]
  const csv = rows.map(row => row.map(v => {
    const value = (v ?? '').replaceAll('"', '""')
    return '"' + (/^[=+@-]/.test(value) ? "'" : '') + value + '"'
  }).join(',')).join('\r\n')
  download(`${a.runId}-${a.epoch}-calls.csv`, '\uFEFF' + csv, 'text/csv;charset=utf-8')
}
