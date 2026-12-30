import type { Account, Manifest, Preparation, Receipt, Call } from '../../protocol/v1.ts'

export type Merchant = 'A' | 'B'
export const merchants: Merchant[] = ['A', 'B']
export type Entry = {
  id: string
  provider?: Merchant
  at?: number
  limit?: string
  units?: string
  unitPrice?: string
  fee?: string
  cumulative?: string
  nonce?: string
  state: Receipt['status'] | 'VERIFYING' | 'UNKNOWN' | 'REJECTED'
  retryAllowed?: boolean
  rejection?: string
  digest?: string | null
}
export type Transfer = { provider: Merchant; amount: string; at: number }
export type Ledger = {
  manifest: Manifest
  account: Account
  calls: Entry[]
  transfers: Transfer[]
  refund?: string
  preparation?: Preparation
  offset: number
}
export type Order = {
  id: string
  provider: Merchant
  limit: string
  units: string
  unitPrice: string
  mode: NonNullable<Call['mode']>
}

export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

export function isUInt(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d{0,77})$/.test(value) && BigInt(value) < 2n ** 256n
}

export function money(input: string) {
  check(/^(0|[1-9]\d{0,75})(\.\d{1,2})?$/.test(input), '请输入正数，最多保留两位小数')
  const [whole, part = ''] = input.split('.')
  const value = BigInt(whole + part.padEnd(2, '0'))
  check(value > 0n && isUInt(String(value)), '金额必须大于零且在有效范围内')
  return String(value)
}

export function amount(value?: bigint | string | null) {
  if (value == null) return '—'
  const n = BigInt(value)
  return (n / 100n).toLocaleString('en-US') + '.' + String(n % 100n).padStart(2, '0')
}
export function percent(value: bigint, total: bigint) {
  return total === 0n ? 0 : Number((value * 1000n + total / 2n) / total) / 10
}
export function sum(a: Account, field: 'registered' | 'settled') {
  return BigInt(a[`${field}A`]) + BigInt(a[`${field}B`])
}
export function unpaid(a: Account, provider: Merchant) {
  const delta = BigInt(a[`registered${provider}`]) - BigInt(a[`settled${provider}`])
  return delta < 0n ? null : delta
}
export function metrics(a: Account) {
  const spent = sum(a, 'registered')
  const settled = sum(a, 'settled')
  const budget = BigInt(a.balance) + settled
  const pending = merchants.some(p => unpaid(a, p) == null) ? null : spent - settled
  return { spent, settled, budget, pending }
}
export function validId(value: string) {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(value)
}
export function requestLink(id: string) {
  return '#records?id=' + encodeURIComponent(id)
}
export function newId() {
  return 'REQ-' + crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()
}
export function short(value: string) {
  return value.length > 16 ? value.slice(0, 6) + '…' + value.slice(-4) : value
}
export function dateTime(at?: number, full = false) {
  if (at == null) return '—'
  const d = new Date(at)
  const [month, day, hour, min, sec] = [d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()]
    .map(n => String(n).padStart(2, '0'))
  return (full ? d.getFullYear() + '-' : '') + month + '-' + day + ' ' + hour + ':' + min + ':' + sec
}
export function clock(ledger: Ledger) {
  return Date.now() + ledger.offset
}
export function isPending(row: Entry) {
  return ['AWAITING_SIGNATURE', 'RESERVED', 'VERIFYING', 'UNKNOWN'].includes(row.state)
}
export function settledRow(row: Entry, a: Account) {
  return row.state === 'CONFIRMED' && !!row.provider && !!row.cumulative &&
    BigInt(row.cumulative) <= BigInt(a[`settled${row.provider}`])
}
export function status(row: Entry, a: Account) {
  if (settledRow(row, a)) return '已结算'
  if (a.phase === 'CLOSED' && isPending(row)) return '待核对'
  if (a.phase === 'CLOSED' && row.state === 'CONFIRMED' && row.cumulative) return '已过期'
  return {
    CONFIRMED: row.cumulative ? '待结算' : '已登记', VERIFYING: '待核对', AWAITING_SIGNATURE: '待补签',
    RESERVED: '已预留', EXPIRED: '已过期', UNKNOWN: '待查询', REJECTED: '预留失败',
  }[row.state]
}
export function timeline(ledger: Ledger, days: number, now = clock(ledger)) {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - days + 1)
  const rows = Array.from({ length: days }, () => {
    const label = [start.getMonth() + 1, start.getDate()].map(n => String(n).padStart(2, '0')).join('/')
    const from = start.getTime()
    const to = start.setDate(start.getDate() + 1)
    return { label, from, to, A: 0n, B: 0n }
  })
  for (const call of ledger.calls) {
    if (call.at != null && call.provider && call.fee && call.cumulative) {
      const day = rows.find(r => r.from <= call.at! && call.at! < r.to)
      if (day) day[call.provider] += BigInt(call.fee)
    }
  }
  return rows
}
