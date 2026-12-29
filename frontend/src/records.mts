import type { Account, Confirmation } from '../../protocol/v1.ts'
import { message, parseConfirmation } from './gateway.mts'
import { isPending, isUInt, status, validId } from './model.mts'
import type { Entry, Ledger, Merchant } from './model.mts'

export type RecordFilters = {
  query: string
  provider: '' | Merchant
  status: string
  pending: boolean
  from: string
  to: string
}

export type RecordRouteState = {
  filters: RecordFilters
  page: number
  id?: string
}

export type RecordSummary = {
  total: number
  verifiedFee: bigint
  verifiedCount: number
  unknownFeeConfirmed: number
  pending: number
}

export type ConfirmationPreview = {
  fee: string
  limit: string
  release: string
  nonce: string
  cumulativeAmount: string
  provider: Merchant
  epoch: string
  registeredBefore: string
  expectedCumulative: string
  deltaMatches: boolean
}

export type ConfirmationCheck =
  | { state: 'empty' }
  | { state: 'invalid'; error: string }
  | { state: 'ready'; data: Confirmation; preview: ConfirmationPreview }

export type RouteTarget =
  | { kind: 'none' }
  | { kind: 'found'; row: Entry }
  | { kind: 'missing'; id: string; canLookup: boolean }

export function emptyFilters(): RecordFilters {
  return { query: '', provider: '', status: '', pending: false, from: '', to: '' }
}

export function hasActiveFilters(filters: RecordFilters): boolean {
  return Boolean(filters.query || filters.provider || filters.status || filters.pending || filters.from || filters.to)
}

export function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(year, month - 1, day)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
}

export function localDate(at?: number): string {
  if (at == null || !Number.isFinite(at)) return ''
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return ''
  return [
    String(d.getFullYear()).padStart(4, '0'),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-')
}

export function isRecordsHash(hash: string): boolean {
  return hash === '#records' || hash.startsWith('#records?')
}

export function parseRecordsHash(hash: string): RecordRouteState {
  const filters = emptyFilters()
  if (!isRecordsHash(hash)) return { filters, page: 0 }
  const queryIndex = hash.indexOf('?')
  if (queryIndex < 0) return { filters, page: 0 }
  const params = new URLSearchParams(hash.slice(queryIndex + 1))
  const rawProvider = params.get('provider')
  const rawFrom = params.get('from') ?? ''
  const rawTo = params.get('to') ?? ''
  const rawPage = params.get('page') ?? ''
  const rawId = (params.get('id') ?? '').trim()

  filters.query = (params.get('q') ?? '').slice(0, 64)
  filters.provider = rawProvider === 'A' || rawProvider === 'B' ? rawProvider : ''
  filters.status = params.get('status') ?? ''
  filters.pending = params.get('pending') === '1'
  filters.from = validDate(rawFrom) ? rawFrom : ''
  filters.to = validDate(rawTo) ? rawTo : ''

  const page = /^[1-9]\d{0,6}$/.test(rawPage) ? Number(rawPage) - 1 : 0
  return rawId ? { filters, page, id: rawId } : { filters, page }
}

export function formatRecordsHash(state: RecordRouteState): string {
  const params = new URLSearchParams()
  const id = state.id?.trim()
  const query = state.filters.query.trim()
  if (id && validId(id)) params.set('id', id)
  if (validId(query)) params.set('q', query)
  if (state.filters.provider) params.set('provider', state.filters.provider)
  if (state.filters.pending) params.set('pending', '1')
  if (state.filters.status) params.set('status', state.filters.status)
  if (validDate(state.filters.from)) params.set('from', state.filters.from)
  if (validDate(state.filters.to)) params.set('to', state.filters.to)
  if (state.page > 0) params.set('page', String(state.page + 1))
  const serialized = params.toString()
  return serialized ? '#records?' + serialized : '#records'
}

export function filterCalls(calls: readonly Entry[], account: Account, filters: RecordFilters): Entry[] {
  const keyword = filters.query.trim().toLowerCase()
  const from = validDate(filters.from) ? filters.from : ''
  const to = validDate(filters.to) ? filters.to : ''
  return calls.filter(row => {
    if (filters.provider && row.provider !== filters.provider) return false
    if (filters.pending && !isPending(row)) return false
    if (filters.status && status(row, account) !== filters.status) return false
    if (keyword && !row.id.toLowerCase().includes(keyword)) return false
    if (from || to) {
      const day = localDate(row.at)
      if (!day) return false
      if (from && day < from) return false
      if (to && day > to) return false
    }
    return true
  })
}

export function verifiedFee(row: Entry): bigint | null {
  if (row.state !== 'CONFIRMED' || !isUInt(row.fee)) return null
  return BigInt(row.fee)
}

export function summarizeCalls(rows: readonly Entry[]): RecordSummary {
  let feeTotal = 0n
  let verifiedCount = 0
  let unknownFeeConfirmed = 0
  let pending = 0
  for (const row of rows) {
    if (isPending(row)) pending++
    if (row.state === 'CONFIRMED') {
      const fee = verifiedFee(row)
      if (fee !== null) {
        feeTotal += fee
        verifiedCount++
      } else {
        unknownFeeConfirmed++
      }
    }
  }
  return { total: rows.length, verifiedFee: feeTotal, verifiedCount, unknownFeeConfirmed, pending }
}

export function paginateCalls<T>(rows: readonly T[], page: number, pageSize = 10) {
  const pages = Math.max(1, Math.ceil(rows.length / pageSize))
  const current = Math.max(0, Math.min(page, pages - 1))
  return { page: current, pages, items: rows.slice(current * pageSize, current * pageSize + pageSize) }
}

export function resolveRouteId(calls: readonly Entry[], id?: string): RouteTarget {
  const target = id?.trim()
  if (!target) return { kind: 'none' }
  const row = calls.find(r => r.id === target)
  if (row) return { kind: 'found', row }
  return { kind: 'missing', id: target, canLookup: validId(target) }
}

export function canRetryReservation(row: Entry): boolean {
  return row.state === 'UNKNOWN' && Boolean(row.provider) && isUInt(row.limit) && row.limit !== '0' && row.retryAllowed === true
}

export function inspectConfirmation(text: string, ledger: Ledger, row: Entry): ConfirmationCheck {
  if (!text.trim()) return { state: 'empty' }
  if (!row.provider || !isUInt(row.limit)) {
    return { state: 'invalid', error: '当前记录缺少服务商或预留上限，无法导入签票' }
  }
  try {
    const data = parseConfirmation(text, ledger, row)
    const provider = row.provider
    const limit = row.limit
    const fee = data.fee
    const release = String(BigInt(limit) - BigInt(fee))
    const registeredBefore = ledger.account[`registered${provider}`]
    const expectedCumulative = String(BigInt(registeredBefore) + BigInt(fee))
    const cumulativeAmount = data.ticket.voucher.cumulativeAmount
    return {
      state: 'ready',
      data,
      preview: {
        fee,
        limit,
        release,
        nonce: data.ticket.voucher.nonce,
        cumulativeAmount,
        provider,
        epoch: data.ticket.voucher.epoch,
        registeredBefore,
        expectedCumulative,
        deltaMatches: expectedCumulative === cumulativeAmount,
      },
    }
  } catch (e) {
    return { state: 'invalid', error: message(e) }
  }
}
