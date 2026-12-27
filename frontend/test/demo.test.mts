import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emptyDemo, payable, runDemo, seedDemo } from '../src/demo.mts'
import { amount, metrics, money, timeline } from '../src/model.mts'
import type { Order } from '../src/model.mts'

const order: Order = { id: 'api-1', provider: 'A', units: '45', unitPrice: '100', limit: '6000', mode: 'SIGN' }

test('fixture · 以最小单位解析两位小数，不丢失大整数精度', () => {
  assert.equal(money('0.05'), '5')
  assert.equal(money('100'), '10000')
  assert.equal(amount(money('9007199254740993.01')), '9,007,199,254,740,993.01')
  assert.equal(amount(null), '—')
  for (const invalid of ['0', '0.001', '', '-1', '01', '1e1', 'NaN']) assert.throws(() => money(invalid))
})

test('fixture · 演示初值与图表分日消费一致', () => {
  const s = seedDemo()
  const { settled, spent, pending, budget } = metrics(s.account)
  assert.deepEqual([budget, spent, settled, pending], [10000n, 3760n, 3097n, 663n])
  assert.equal(s.account.available, '6240')
  assert.equal(timeline(s, 14).reduce((v, d) => v + d.A + d.B, 0n), spent)
})

test('fixture · 预留 60、消费 45、结算后可用仍为 55，错误或重复操作不入账', () => {
  const base = emptyDemo()
  const s = runDemo(base, { type: 'invoke', order })
  assert.equal(base.account.available, '10000')
  assert.equal(s.account.available, '5500')
  assert.equal(s.account.balance, '10000')
  assert.throws(() => runDemo(s, { type: 'invoke', order }))
  assert.throws(() => runDemo(s, { type: 'invoke', order: { ...order, id: 'new', limit: '4400' } }))
  assert.throws(() => runDemo(s, { type: 'invoke', order: { ...order, id: 'new' } }))
  const paid = runDemo(s, { type: 'settle', provider: 'A' })
  assert.equal(paid.account.balance, '5500')
  assert.equal(paid.account.available, '5500')
  assert.equal(paid.account.settledA, '4500')
  assert.throws(() => runDemo(paid, { type: 'settle', provider: 'A' }))
})

test('fixture · 拒签暂停，补签后保留关账状态，双方清退后开启新轮次', () => {
  let s = runDemo(emptyDemo(), { type: 'invoke', order: { ...order, mode: 'DECLINE' } })
  assert.equal(s.account.reserved, '6000')
  assert.equal(s.account.gate, 'PAUSED')
  assert.equal(s.account.available, null)
  assert.throws(() => runDemo(s, { type: 'invoke', order: { ...order, provider: 'B', id: 'other' } }))
  s = runDemo(s, { type: 'prepare' })
  assert.deepEqual(s.preparation, { status: 'WAITING', pendingIds: [order.id] })
  assert.throws(() => runDemo(s, { type: 'close' }))
  s = runDemo(s, { type: 'recover', id: order.id })
  assert.equal(s.account.gate, 'CLOSING')
  assert.equal(s.account.reserved, '0')
  assert.equal(s.preparation?.status, 'READY')
  s = runDemo(s, { type: 'close' })
  assert.equal(s.refund, '5500')
  assert.deepEqual([s.account.gate, s.account.balance, s.account.settledA], ['CLOSED', '0', '4500'])
  s = runDemo(s, { type: 'open', balance: '10000' })
  assert.equal(s.account.epoch, '2')
  assert.deepEqual(s.calls, [])
})

test('fixture · 丢回复时仅兑付上一张已收票，核对后只增加差额', () => {
  let s = runDemo(emptyDemo(), { type: 'invoke', order })
  const next = { ...order, id: 'api-2', units: '5', limit: '500', mode: 'DROP_REPLY' as const }
  s = runDemo(s, { type: 'invoke', order: next })
  assert.equal(payable(s, 'A'), 4500n)
  assert.throws(() => runDemo(s, { type: 'invoke', order: { ...next, id: 'api-3' } }))
  s = runDemo(s, { type: 'settle', provider: 'A' })
  assert.equal(s.account.available, '5000')
  s = runDemo(s, { type: 'recover', id: next.id })
  assert.equal(payable(s, 'A'), 500n)
  assert.equal(s.calls.length, 2)
  assert.throws(() => runDemo(s, { type: 'recover', id: next.id }))
})

test('fixture · 冻结后截止前可兑付，截止时仅可提款', () => {
  const start = 1000000
  const called = runDemo(emptyDemo(), { type: 'invoke', order }, start)
  const frozen = runDemo(called, { type: 'freeze' }, start)
  const deadline = start + 86400_000
  assert.equal(frozen.account.deadline, String(deadline / 1000))
  assert.throws(() => runDemo(frozen, { type: 'withdraw' }, deadline - 1))
  assert.throws(() => runDemo(frozen, { type: 'settle', provider: 'A' }, deadline))
  assert.equal(runDemo(frozen, { type: 'settle', provider: 'A' }, deadline - 1).account.balance, '5500')
  const closed = runDemo(frozen, { type: 'withdraw' }, deadline)
  assert.equal(closed.account.gate, 'CLOSED')
  assert.equal(closed.refund, '10000')
})
