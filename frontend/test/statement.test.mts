import assert from 'node:assert/strict'
import test from 'node:test'
import type { Entry, Ledger } from '../src/model.mts'
import { cleanCalls, parseStatement, snapshot, sourceOf } from '../src/statement.mts'

const ID = '550e8400-e29b-41d4-a716-446655440000'
const VAULT = '0x11Aa22Bb33Cc44Dd55Ee66Ff77889900AaBbCcDd'
const USER = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01'
const NOW = 1_750_000_000_000

function baseStatement(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID,
    source: 'demo',
    runId: 'demo-local',
    chainId: '31337',
    vault: VAULT,
    user: USER,
    epoch: '2',
    updatedAt: NOW,
    phase: 'ACTIVE',
    device: '  MacBook Pro  ',
    registeredA: '500',
    settledA: '200',
    calls: [{
      id: 'REQ-01',
      state: 'CONFIRMED',
      provider: 'A',
      at: NOW - 1000,
      units: '10',
      unitPrice: '50',
      limit: '600',
      fee: '500',
      nonce: '1',
      cumulative: '500',
    }],
    transfers: [{ provider: 'A', amount: '200', at: NOW - 500 }],
    ...overrides,
  }
}

test('sourceOf 按 runId 映射来源', () => {
  assert.equal(sourceOf('demo-local'), 'demo')
  assert.equal(sourceOf('fixture-v1'), 'fixture')
  assert.equal(sourceOf('prod-run-01'), 'gateway')
})

test('parseStatement 校验通过、归一化地址与设备名并保证键顺序确定', () => {
  const parsed = parseStatement(baseStatement())
  assert.equal(parsed.vault, VAULT.toLowerCase())
  assert.equal(parsed.user, USER.toLowerCase())
  assert.equal(parsed.device, 'MacBook Pro')
  assert.deepEqual(Object.keys(parsed), [
    'id', 'source', 'runId', 'chainId', 'vault', 'user', 'epoch',
    'updatedAt', 'phase', 'device', 'registeredA', 'settledA', 'calls', 'transfers',
  ])

  const reversed = parseStatement({
    transfers: [{ at: NOW - 500, amount: '200', provider: 'A' }],
    calls: [{
      cumulative: '500', nonce: '1', fee: '500', limit: '600', unitPrice: '50',
      units: '10', at: NOW - 1000, provider: 'A', state: 'CONFIRMED', id: 'REQ-01',
    }],
    settledA: '200',
    registeredA: '500',
    device: 'MacBook Pro',
    phase: 'ACTIVE',
    updatedAt: NOW,
    epoch: '2',
    user: USER.toLowerCase(),
    vault: VAULT.toUpperCase().replace('0X', '0x'),
    chainId: '31337',
    runId: 'demo-local',
    source: 'demo',
    id: ID,
  })
  assert.equal(JSON.stringify(parsed), JSON.stringify(reversed))
})

test('parseStatement 支持历史未知记录、null 阶段与缺失金额', () => {
  const parsed = parseStatement({
    id: ID,
    source: 'gateway',
    runId: 'gw-legacy-1',
    chainId: '1',
    vault: VAULT,
    user: USER,
    epoch: '0',
    updatedAt: 8_640_000_000_000_000,
    phase: null,
    device: '旧浏览器',
    settledA: '999',
    registeredA: '100',
    calls: [
      { id: 'REQ-OLD-1', state: 'UNKNOWN' },
      { id: 'REQ-OLD-2', state: 'VERIFYING', fee: '10' },
    ],
    transfers: [],
  })
  assert.equal(parsed.phase, null)
  assert.deepEqual(parsed.calls, [
    { id: 'REQ-OLD-1', state: 'UNKNOWN' },
    { id: 'REQ-OLD-2', state: 'VERIFYING', fee: '10' },
  ])
  const fixture = parseStatement(baseStatement({ source: 'fixture', runId: 'fixture-v1', transfers: [] }))
  assert.equal(fixture.source, 'fixture')
  assert.equal(parsed.registeredB, undefined)
})

test('parseStatement 拒绝非法字段、额外字段、重复 id 与越界输入', () => {
  const protoInjected = JSON.parse(
    `{"__proto__":{},${JSON.stringify(baseStatement()).slice(1)}`,
  )
  const badCases: unknown[] = [
    null,
    [],
    new Date(),
    baseStatement({ extra: 'secret' }),
    protoInjected,
    baseStatement({ id: ID.toUpperCase() }),
    baseStatement({ id: '550e8400-e29b-11d4-a716-446655440000' }),
    baseStatement({ id: '550e8400-e29b-41d4-0716-446655440000' }),
    baseStatement({ device: '   ' }),
    baseStatement({ device: 'a'.repeat(41) }),
    baseStatement({ device: 'Mac\nBook' }),
    baseStatement({ device: 'Mac\tBook' }),
    baseStatement({ device: 'Mac\x00' }),
    baseStatement({ device: 'Mac\x7f' }),
    baseStatement({ source: 'gateway', runId: 'demo-local' }),
    baseStatement({ source: 'demo', runId: 'gw-1' }),
    baseStatement({ source: 'gateway', runId: 'bad id' }),
    baseStatement({ chainId: '01' }),
    baseStatement({ epoch: '-1' }),
    baseStatement({ refund: 100 }),
    baseStatement({ refund: null }),
    baseStatement({ vault: '0x0000000000000000000000000000000000000000' }),
    baseStatement({ user: '0x1234' }),
    baseStatement({ phase: 'INVALID' }),
    baseStatement({ phase: undefined }),
    baseStatement({ updatedAt: 0 }),
    baseStatement({ updatedAt: 8_640_000_000_000_001 }),
    baseStatement({ updatedAt: 1.5 }),
    baseStatement({ calls: [{ id: 'REQ-1', state: 'CONFIRMED', digest: '0xabc' }] }),
    baseStatement({ calls: [{ id: 'REQ-1', state: 'REJECTED', retryAllowed: true }] }),
    baseStatement({ calls: [{ id: 'REQ-1', state: 'REJECTED', rejection: 'DECLINED' }] }),
    baseStatement({ calls: [{ id: 'REQ-1', state: 'UNKNOWN', signature: '0xdead' }] }),
    baseStatement({ calls: [{ id: 'REQ-1', state: 'UNKNOWN', at: 0 }] }),
    baseStatement({ calls: [{ id: 'REQ-1', state: 'UNKNOWN', fee: null }] }),
    baseStatement({ calls: [{ id: 'REQ-1', state: 'UNKNOWN' }, { id: 'REQ-1', state: 'CONFIRMED' }] }),
    baseStatement({ calls: [{ id: 'REQ-1', state: 'UNKNOWN', provider: 'C' }] }),
    baseStatement({ source: 'gateway', runId: 'gw-1', transfers: [{ provider: 'A', amount: '1', at: NOW }] }),
    baseStatement({ source: 'fixture', runId: 'fixture-v1', transfers: [{ provider: 'A', amount: '1', at: NOW }] }),
    baseStatement({ transfers: [{ provider: 'A', amount: '1', at: NOW, extra: 1 }] }),
    baseStatement({
      calls: Array.from({ length: 5001 }, (_, i) => ({ id: `REQ-${i}`, state: 'UNKNOWN' })),
    }),
    baseStatement({
      transfers: Array.from({ length: 5001 }, () => ({ provider: 'A', amount: '1', at: NOW })),
    }),
  ]
  for (const input of badCases) {
    assert.throws(() => parseStatement(input), Error)
  }
})

test('cleanCalls 主动剔除 digest、retryAllowed、rejection 与未知属性', () => {
  const dirty: Entry[] = [
    Object.assign(
      {
        id: 'REQ-1',
        state: 'CONFIRMED' as const,
        provider: 'B' as const,
        at: NOW,
        fee: '120',
        digest: '0x1234',
        retryAllowed: false,
        rejection: 'NONE',
      },
      { signature: '0xsecret' },
    ),
    { id: 'REQ-2', state: 'UNKNOWN', digest: null },
  ]
  const cleaned = cleanCalls(dirty)
  assert.deepEqual(cleaned, [
    { id: 'REQ-1', state: 'CONFIRMED', provider: 'B', at: NOW, fee: '120' },
    { id: 'REQ-2', state: 'UNKNOWN' },
  ])
  assert.equal('digest' in cleaned[0], false)
  assert.equal('signature' in cleaned[0], false)
  assert.equal(dirty[0].digest, '0x1234')
})

test('snapshot 从 Ledger 精简生成只读快照并剔除敏感与无关信息', () => {
  const baseLedger = (runId: string): Ledger => ({
    manifest: {
      runId,
      chainId: '31337',
      token: '0x2222222222222222222222222222222222222222',
      vault: VAULT,
      startBlock: '1',
      user: USER,
      session: '0x3333333333333333333333333333333333333333',
      providerA: '0x4444444444444444444444444444444444444444',
      providerB: '0x5555555555555555555555555555555555555555',
    },
    account: {
      runId,
      user: USER,
      blockNumber: '12',
      epoch: '3',
      session: '0x3333333333333333333333333333333333333333',
      phase: 'CLOSED',
      deadline: '9999999',
      balance: '100',
      registeredA: '300',
      registeredB: '0',
      settledA: '300',
      settledB: '0',
      reserved: '0',
      available: '100',
      gate: 'CLOSED',
    },
    calls: [
      { id: 'REQ-A', state: 'CONFIRMED', provider: 'A', at: NOW - 10, fee: '300', digest: '0xabc' },
      { id: 'REQ-B', state: 'REJECTED', retryAllowed: true, rejection: 'DECLINED' },
    ],
    transfers: [
      Object.assign({ provider: 'A' as const, amount: '300', at: NOW - 5 }, { txHash: '0xdead' }),
    ],
    refund: '100',
    preparation: { status: 'WAITING', pendingIds: ['REQ-B'] },
    offset: 50,
  })

  const demoSnap = snapshot(baseLedger('demo-local'), ID, '  演示设备  ', NOW)
  assert.equal(demoSnap.source, 'demo')
  assert.equal(demoSnap.user, USER.toLowerCase())
  assert.equal(demoSnap.device, '演示设备')
  assert.equal(demoSnap.refund, '100')
  assert.deepEqual(demoSnap.calls, [
    { id: 'REQ-A', state: 'CONFIRMED', provider: 'A', at: NOW - 10, fee: '300' },
    { id: 'REQ-B', state: 'REJECTED' },
  ])
  assert.deepEqual(demoSnap.transfers, [{ provider: 'A', amount: '300', at: NOW - 5 }])
  assert.equal('session' in demoSnap, false)
  assert.equal('preparation' in demoSnap, false)

  const gwSnap = snapshot(baseLedger('prod-gw-9'), ID, '生产设备', NOW)
  assert.equal(gwSnap.source, 'gateway')
  assert.deepEqual(gwSnap.transfers, [])

  assert.throws(() => snapshot(baseLedger('demo-local'), 'not-uuid', '设备', NOW), Error)
})
