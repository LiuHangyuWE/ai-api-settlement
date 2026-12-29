import fixture from '../../testing/v1.json' with { type: 'json' }
import { check, clock, isPending, isUInt, merchants, metrics, validId, newId } from './model.mts'
import type { Ledger, Merchant, Order, Entry } from './model.mts'

// 只复用公开身份。演示数据没有签名、摘要或交易哈希。
export function emptyDemo(epoch = '1', balance = '10000'): Ledger {
  const manifest = { ...fixture.manifest, runId: 'demo-local' }
  return {
    manifest, offset: 0, calls: [], transfers: [],
    account: {
      ...fixture.snapshot, phase: 'ACTIVE', runId: manifest.runId, epoch, balance, available: balance,
      registeredA: '0', registeredB: '0', reserved: '0', gate: 'OPEN',
    },
  }
}

function reconcile(s: Ledger) {
  const a = s.account
  const { pending } = metrics(a)
  const held = s.calls.filter(c => c.state === 'AWAITING_SIGNATURE' || c.state === 'RESERVED')
  a.reserved = String(held.reduce((n, row) => n + BigInt(row.limit!), 0n))
  a.gate = a.phase === 'CLOSED' ? 'CLOSED' : a.phase === 'FROZEN' ? 'FROZEN'
    : s.preparation ? 'CLOSING' : held.length ? 'PAUSED' : 'OPEN'
  check(pending !== null, '已结水位超过登记累计额')
  const available = BigInt(a.balance) - pending - BigInt(a.reserved)
  check(a.gate === 'CLOSED' || available >= 0n, '可用额度不足')
  a.available = a.gate === 'OPEN' ? String(available) : null
  if (a.gate === 'CLOSING') {
    const pendingIds = s.calls.filter(isPending).map(c => c.id)
    s.preparation = pendingIds.length ? { status: 'WAITING', pendingIds } : {
      status: 'READY',
      list: { user: a.user, epoch: a.epoch, providerA: s.manifest.providerA, providerB: s.manifest.providerB,
        totalA: a.registeredA, totalB: a.registeredB },
    }
  }
  return s
}

function register(s: Ledger, row: Entry) {
  const key = `registered${row.provider!}` as const
  const cumulative = String(BigInt(s.account[key]) + BigInt(row.fee!))
  const nonce = 1 + s.calls.filter(c => c.provider === row.provider && c.nonce).length
  s.account[key] = cumulative
  Object.assign(row, { cumulative, nonce: String(nonce), state: 'CONFIRMED' })
}

function invoke(s: Ledger, order: Order, at: number) {
  const { id, provider, limit, units, unitPrice, mode } = order
  check(validId(id) && !s.calls.some(r => r.id === id), '请求编号无效或已使用')
  check(s.account.gate === 'OPEN' && s.account.available != null, '当前账户无法接单')
  check(!s.calls.some(c => c.provider === provider && isPending(c)), '请先核对该服务商的未决请求')
  check([units, unitPrice, limit].every(v => isUInt(v) && v !== '0'), '用量、单价和上限须为正数')
  const fee = BigInt(units) * BigInt(unitPrice)
  check(fee <= BigInt(limit), '实际费用超出预留上限')
  check(BigInt(limit) <= BigInt(s.account.available), '预留上限超过可用额度')
  const row: Entry = { id, provider, limit, units, unitPrice, at, fee: String(fee), state: 'AWAITING_SIGNATURE' }
  if (mode !== 'DECLINE') {
    register(s, row)
    if (mode === 'DROP_REPLY') row.state = 'VERIFYING'
  }
  s.calls.unshift(row)
}

export function payable(s: Ledger, p: Merchant) {
  const latest = s.calls.find(c => c.provider === p && c.state === 'CONFIRMED')
  return latest ? BigInt(latest.cumulative!) - BigInt(s.account[`settled${p}`]) : 0n
}
function pay(s: Ledger, provider: Merchant, at: number) {
  const delta = payable(s, provider)
  check(delta > 0n && delta <= BigInt(s.account.balance), '没有可兑付的票据或余额不足')
  const key = `settled${provider}` as const
  s.account[key] = String(BigInt(s.account[key]) + delta)
  s.account.balance = String(BigInt(s.account.balance) - delta)
  s.transfers.unshift({ provider, amount: String(delta), at })
}
function finish(s: Ledger) {
  s.refund = s.account.balance
  s.account.phase = 'CLOSED'
  s.account.balance = '0'
  delete s.preparation
  for (const row of s.calls) {
    if (isPending(row)) row.state = 'EXPIRED'
  }
}

export type Action =
  | { type: 'invoke'; order: Order }
  | { type: 'recover'; id: string }
  | { type: 'settle'; provider: Merchant }
  | { type: 'prepare' | 'close' | 'freeze' | 'advance' | 'withdraw' }
  | { type: 'open'; balance: string }

export function runDemo(source: Ledger, action: Action, now = clock(source)) {
  const s = structuredClone(source)
  const a = s.account
  const active = a.phase === 'ACTIVE'
  const frozen = a.phase === 'FROZEN'
  const expired = BigInt(Math.floor(now / 1000)) >= BigInt(a.deadline)
  switch (action.type) {
    case 'invoke':
      invoke(s, action.order, now)
      break
    case 'recover': {
      const row = s.calls.find(c => c.id === action.id)
      check(active && row && isPending(row), '当前请求不能补签或核对')
      if (row.state === 'VERIFYING') row.state = 'CONFIRMED'
      else register(s, row)
      break
    }
    case 'settle':
      check(active || (frozen && !expired), '已超过兑付期限')
      pay(s, action.provider, now)
      break
    case 'prepare':
      check(active, '仅活跃账户可关账')
      s.preparation = { status: 'WAITING', pendingIds: [] }
      break
    case 'close':
      check(active && s.preparation?.status === 'READY', '请先完成关账核对')
      for (const p of merchants) if (payable(s, p) > 0n) pay(s, p, now)
      finish(s)
      break
    case 'freeze':
      check(active, '仅活跃账户可冻结')
      a.phase = 'FROZEN'
      a.deadline = String(Math.floor(now / 1000) + 86400)
      delete s.preparation
      break
    case 'advance':
      check(frozen && !expired, '当前没有进行中的挑战窗口')
      s.offset += Number(a.deadline) * 1000 - now
      break
    case 'withdraw':
      check(frozen && expired, '尚未到提款时间')
      finish(s)
      break
    case 'open': {
      check(a.phase === 'CLOSED' && isUInt(action.balance) && action.balance !== '0', '请先清退并填写入金金额')
      const next = emptyDemo(String(BigInt(a.epoch) + 1n), action.balance)
      next.account.blockNumber = String(BigInt(a.blockNumber) + 1n)
      next.offset = s.offset
      return next
    }
  }
  if (['settle', 'close', 'freeze', 'advance', 'withdraw'].includes(action.type))
    a.blockNumber = String(BigInt(a.blockNumber) + 1n)
  return reconcile(s)
}

export function seedDemo(now = Date.now()) {
  const s = emptyDemo()
  const fees = {
    A: [48, 128, 86, 232, 140, 184, 95, 172, 298, 192, 242, 135, 210, 318],
    B: [28, 55, 130, 78, 44, 122, 54, 99, 62, 126, 174, 74, 128, 106],
  }
  for (let i = 0; i < 14; i++) {
    const d = new Date(now)
    d.setDate(d.getDate() + i - 13)
    d.setHours(0, 0, 0, 0)
    const span = i === 13 ? now - d.getTime() : 84600000
    for (const p of (i % 2 ? ['B', 'A'] : ['A', 'B']) as Merchant[]) {
      const fee = fees[p][i]
      const price = fee % 5 === 0 ? 5 : fee % 2 === 0 ? 2 : 1
      const at = d.getTime() + Math.floor(span * ((p === 'A') === !!(i % 2) ? .92 : .64))
      invoke(s, { id: newId(), provider: p, units: String(fee / price), unitPrice: String(price),
        limit: String(Math.ceil(fee / 100) * 100), mode: 'SIGN' }, at)
      if (p === 'A' ? [2, 6, 8, 10].includes(i) : [1, 4, 8, 11, 13].includes(i)) pay(s, p, at + 1)
      reconcile(s)
    }
  }
  s.account.blockNumber = '11'
  return s
}
