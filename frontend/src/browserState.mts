import { isUInt, validId } from './model.mts'
import type { Entry, Ledger } from './model.mts'
import { parseManifest } from './gateway.mts'

const states = ['UNKNOWN', 'REJECTED', 'AWAITING_SIGNATURE', 'VERIFYING', 'EXPIRED', 'RESERVED', 'CONFIRMED']
function isEntry(value: unknown): value is Entry {
  if (!value || typeof value !== 'object') return false
  const r = value as Entry
  return typeof r.id === 'string' && validId(r.id) && states.includes(r.state)
    && (!r.provider || r.provider === 'A' || r.provider === 'B')
    && (r.at == null || Number.isFinite(r.at))
    && [r.units, r.limit, r.unitPrice, r.fee, r.nonce, r.cumulative].every(n => n == null || isUInt(n))
    && (r.rejection == null || typeof r.rejection === 'string')
    && (r.digest == null || typeof r.digest === 'string')
}

export function readEntries(value: unknown): Entry[] {
  // 刷新后重试前重新查询，旧页面的 NOT_FOUND 不代表现在仍未受理。
  return Array.isArray(value) ? value.filter(isEntry).map(({ retryAllowed, ...entry }) => entry) : []
}

export function isLedger(value: unknown): value is Ledger {
  if (!value || typeof value !== 'object') return false
  const { account: a, manifest, calls, transfers, offset, refund, preparation } = value as Ledger
  try {
    if (parseManifest(JSON.stringify(manifest)).runId !== 'demo-local' || a.runId !== manifest.runId
        || a.session !== manifest.session || a.user !== manifest.user) return false
    if (![a.epoch, a.blockNumber, a.balance, a.reserved, a.deadline, a.registeredA, a.registeredB,
      a.settledA, a.settledB].every(isUInt) || !Number.isFinite(offset) || (refund != null && !isUInt(refund))) return false
    if (!['ACTIVE', 'FROZEN', 'CLOSED'].includes(a.phase) || !['OPEN', 'CLOSING', 'PAUSED', 'CLOSED', 'FROZEN'].includes(a.gate)
      || (a.gate === 'OPEN' ? !isUInt(a.available) : a.available !== null)) return false
    if (preparation && !(preparation.status === 'WAITING' ? Array.isArray(preparation.pendingIds)
      && preparation.pendingIds.every(id => typeof id === 'string' && validId(id))
      : preparation.status === 'READY' && isUInt(preparation.list.totalA) && isUInt(preparation.list.totalB))) return false
    return Array.isArray(calls) && calls.every(r => isEntry(r) && r.provider && r.at != null && r.limit && r.fee
      && (r.state !== 'CONFIRMED' || r.cumulative))
      && Array.isArray(transfers) && transfers.every(t => Number.isFinite(t.at) && isUInt(t.amount)
        && (t.provider === 'A' || t.provider === 'B'))
  } catch { return false }
}
