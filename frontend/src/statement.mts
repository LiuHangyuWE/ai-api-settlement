import type { Statement } from './accountTypes.mts'
import type { Entry, Ledger, Merchant, Transfer } from './model.mts'
import { check, isUInt, validId } from './model.mts'

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/
const MAX_TIME = 8_640_000_000_000_000
const MAX_ITEMS = 5000

const STATEMENT_KEYS = new Set([
  'id', 'source', 'runId', 'chainId', 'vault', 'user', 'epoch', 'updatedAt', 'phase', 'device',
  'registeredA', 'registeredB', 'settledA', 'settledB', 'refund', 'calls', 'transfers', 'imported',
])
const CALL_KEYS = new Set([
  'id', 'state', 'provider', 'at', 'units', 'unitPrice', 'limit', 'fee', 'nonce', 'cumulative',
])
const TRANSFER_KEYS = new Set(['provider', 'amount', 'at'])
const PHASES = new Set<unknown>(['ACTIVE', 'FROZEN', 'CLOSED', 'EMPTY', null])
const STATES = new Set<unknown>([
  'RESERVED', 'AWAITING_SIGNATURE', 'EXPIRED', 'CONFIRMED', 'VERIFYING', 'UNKNOWN', 'REJECTED',
])
const CALL_UINTS = ['units', 'unitPrice', 'limit', 'fee', 'nonce', 'cumulative'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function assertObject(value: unknown, allowed: Set<string>, label: string): Record<string, unknown> {
  check(isRecord(value), `${label}格式无效`)
  for (const key of Object.keys(value)) {
    check(allowed.has(key), `${label}包含未允许的字段`)
  }
  return value
}

function parseUInt(value: unknown, label: string): string {
  check(isUInt(value), `${label}格式无效`)
  return value
}

function parseAddress(value: unknown, label: string): string {
  check(typeof value === 'string' && ADDRESS.test(value), `${label}地址无效`)
  const normalized = value.toLowerCase()
  check(normalized !== ZERO_ADDRESS, `${label}不能为零地址`)
  return normalized
}

function parseTime(value: unknown, label: string): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_TIME, `${label}时间无效`)
  return value
}

function parseDevice(value: unknown): string {
  check(typeof value === 'string' && !CONTROL_CHAR.test(value), '设备名无效')
  const trimmed = value.trim()
  check(trimmed.length >= 1 && trimmed.length <= 40, '设备名长度无效')
  return trimmed
}

function parseMerchant(value: unknown, label: string): Merchant {
  check(value === 'A' || value === 'B', `${label}服务商无效`)
  return value
}

function parseCall(value: unknown): Entry {
  const raw = assertObject(value, CALL_KEYS, '调用记录')
  const id = raw.id
  check(typeof id === 'string' && validId(id), '调用 id 无效')
  const state = raw.state
  check(STATES.has(state), '调用状态无效')
  const out: Entry = { id, state: state as Entry['state'] }
  if (raw.provider !== undefined) out.provider = parseMerchant(raw.provider, '调用记录')
  if (raw.at !== undefined) out.at = parseTime(raw.at, '调用记录')
  for (const key of CALL_UINTS) {
    const field = raw[key]
    if (field !== undefined) out[key] = parseUInt(field, key)
  }
  return out
}

function parseTransfer(value: unknown): Transfer {
  const raw = assertObject(value, TRANSFER_KEYS, '转账记录')
  return {
    provider: parseMerchant(raw.provider, '转账记录'),
    amount: parseUInt(raw.amount, '转账金额'),
    at: parseTime(raw.at, '转账记录'),
  }
}

export function sourceOf(runId: string): Statement['source'] {
  if (runId === 'demo-local') return 'demo'
  if (runId === 'fixture-v1') return 'fixture'
  return 'gateway'
}

export function cleanCalls(entries: Entry[]): Entry[] {
  return entries.map((entry) => {
    const out: Entry = { id: entry.id, state: entry.state }
    if (entry.provider !== undefined) out.provider = entry.provider
    if (entry.at !== undefined) out.at = entry.at
    for (const key of CALL_UINTS) {
      const field = entry[key]
      if (field !== undefined) out[key] = field
    }
    return out
  })
}

export function parseStatement(value: unknown): Statement {
  const raw = assertObject(value, STATEMENT_KEYS, '账单')
  const id = raw.id
  check(typeof id === 'string' && UUID_V4.test(id), '账单 id 无效')
  const runId = raw.runId
  check(typeof runId === 'string' && validId(runId), 'runId 无效')
  const source = sourceOf(runId)
  check(raw.source === source, '账单来源与 runId 不匹配')
  const chainId = parseUInt(raw.chainId, 'chainId')
  const vault = parseAddress(raw.vault, 'vault')
  const user = parseAddress(raw.user, 'user')
  const epoch = parseUInt(raw.epoch, 'epoch')
  const updatedAt = parseTime(raw.updatedAt, 'updatedAt')
  const phase = raw.phase
  check(PHASES.has(phase), '账单阶段无效')
  const device = parseDevice(raw.device)
  check(raw.imported === undefined || raw.imported === true, '访客副本标记无效')

  check(Array.isArray(raw.calls) && raw.calls.length <= MAX_ITEMS, '调用记录数量无效')
  const seen = new Set<string>()
  const calls: Entry[] = []
  for (const item of raw.calls) {
    const entry = parseCall(item)
    check(!seen.has(entry.id), `调用记录编号重复`)
    seen.add(entry.id)
    calls.push(entry)
  }

  check(Array.isArray(raw.transfers) && raw.transfers.length <= MAX_ITEMS, '转账记录数量无效')
  check(source === 'demo' || raw.transfers.length === 0, '仅演示模式允许转账记录')
  const transfers: Transfer[] = []
  for (const item of raw.transfers) transfers.push(parseTransfer(item))

  return {
    id, source, runId, chainId, vault, user, epoch, updatedAt,
    phase: phase as Statement['phase'], device,
    ...(raw.registeredA !== undefined ? { registeredA: parseUInt(raw.registeredA, 'registeredA') } : {}),
    ...(raw.registeredB !== undefined ? { registeredB: parseUInt(raw.registeredB, 'registeredB') } : {}),
    ...(raw.settledA !== undefined ? { settledA: parseUInt(raw.settledA, 'settledA') } : {}),
    ...(raw.settledB !== undefined ? { settledB: parseUInt(raw.settledB, 'settledB') } : {}),
    ...(raw.refund !== undefined ? { refund: parseUInt(raw.refund, 'refund') } : {}),
    calls, transfers, ...(raw.imported === true ? { imported: true as const } : {}),
  }
}

export function snapshot(ledger: Ledger, id: string, device: string, updatedAt: number): Statement {
  const { manifest, account } = ledger
  const source = sourceOf(manifest.runId)
  const raw: Record<string, unknown> = {
    id,
    source,
    runId: manifest.runId,
    chainId: manifest.chainId,
    vault: manifest.vault,
    user: manifest.user,
    epoch: account.epoch,
    updatedAt,
    phase: account.phase,
    device,
    registeredA: account.registeredA,
    registeredB: account.registeredB,
    settledA: account.settledA,
    settledB: account.settledB,
    calls: cleanCalls(ledger.calls),
    transfers: source === 'demo'
      ? ledger.transfers.map((t) => ({ provider: t.provider, amount: t.amount, at: t.at }))
      : [],
  }
  if (ledger.refund !== undefined) raw.refund = ledger.refund
  return parseStatement(raw)
}
