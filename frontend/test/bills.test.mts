import test from 'node:test'
import assert from 'node:assert/strict'
import type { Cloud, Statement } from '../src/accountTypes.mts'
import type { Entry } from '../src/model.mts'
import {
  billCsvName, buildBillCsv, callStatus, csvCell, exactToken, filterBillCalls,
  filterBills, formatToken, paginate, sortBills, summarizeBill, summarizeCalls,
  syncStatusInfo,
} from '../src/bills.mts'

function makeBill(overrides: Partial<Statement> = {}): Statement {
  return {
    id: 'bill-1',
    source: 'gateway',
    runId: 'run-alpha',
    chainId: '31337',
    vault: '0x1111111111111111111111111111111111111111',
    user: '0x2222222222222222222222222222222222222222',
    epoch: '2',
    updatedAt: Date.UTC(2026, 11, 20, 10, 30, 0),
    phase: 'ACTIVE',
    device: 'MacBook Air',
    registeredA: '5000',
    registeredB: '3000',
    settledA: '2000',
    settledB: '1000',
    refund: '1500',
    calls: [],
    transfers: [],
    ...overrides,
  }
}

test('sortBills 与 filterBills 按时间倒序并支持来源和关键词筛选', () => {
  const bills = [
    makeBill({ id: 'b1', source: 'demo', runId: 'demo-local', device: 'Chrome 办公室', epoch: '1', updatedAt: 1000 }),
    makeBill({ id: 'b2', source: 'gateway', runId: 'run-prod-02', device: 'MacBook Pro', epoch: '4', updatedAt: 3000 }),
    makeBill({ id: 'b3', source: 'fixture', runId: 'fixture-v1', device: 'iPad 测试机', epoch: '2', updatedAt: 2000 }),
  ]

  const sorted = sortBills(bills)
  assert.deepEqual(sorted.map(b => b.id), ['b2', 'b3', 'b1'])
  assert.deepEqual(bills.map(b => b.id), ['b1', 'b2', 'b3'])

  assert.deepEqual(filterBills(bills, { source: 'fixture', query: '' }).map(b => b.id), ['b3'])
  assert.deepEqual(filterBills(bills, { source: '', query: 'macbook' }).map(b => b.id), ['b2'])
  assert.deepEqual(filterBills(bills, { source: '', query: 'DEMO-LOCAL' }).map(b => b.id), ['b1'])
  assert.deepEqual(filterBills(bills, { source: 'gateway', query: 'iPad' }), [])
})

test('paginate 正确处理空列表与越界页码', () => {
  assert.deepEqual(paginate([], 3, 6), { page: 0, pages: 1, total: 0, items: [] })
  const data = [1, 2, 3, 4, 5]
  assert.deepEqual(paginate(data, -2, 2), { page: 0, pages: 3, total: 5, items: [1, 2] })
  assert.deepEqual(paginate(data, 10, 2), { page: 2, pages: 3, total: 5, items: [5] })
})

test('summarizeBill 使用 BigInt 保留大数精度且缺失字段返回 null', () => {
  const bigA = '123456789012345678901234567890'
  const bigB = '110'
  const full = makeBill({
    registeredA: bigA,
    registeredB: bigB,
    settledA: '123456789012345678901234567000',
    settledB: '100',
    refund: '900719925474099312',
    transfers: [
      { provider: 'A', amount: '123456789012345678901234567000', at: 1000 },
      { provider: 'B', amount: '100', at: 2000 },
    ],
  })
  const summary = summarizeBill(full)
  assert.equal(summary.registeredTotal, 123456789012345678901234568000n)
  assert.equal(summary.settledTotal, 123456789012345678901234567100n)
  assert.equal(summary.unpaidTotal, 900n)
  assert.equal(summary.refund, 900719925474099312n)
  assert.equal(summary.transfers.total, 123456789012345678901234567100n)
  assert.equal(exactToken(summary.registeredTotal), '1234567890123456789012345680.00')
  assert.equal(formatToken(summary.refund), '9,007,199,254,740,993.12')

  const partial = makeBill({ registeredB: undefined, settledA: undefined, refund: undefined })
  const missing = summarizeBill(partial)
  assert.equal(missing.registeredTotal, null)
  assert.equal(missing.settledTotal, null)
  assert.equal(missing.refund, null)
  assert.equal(formatToken(missing.registeredTotal), '—')
  assert.equal(exactToken(missing.refund), '—')
})

test('summarizeCalls 仅合计 CONFIRMED 且 fee 存在的请求并区分账户累计', () => {
  const calls: Entry[] = [
    { id: 'REQ-1', provider: 'A', state: 'CONFIRMED', fee: '1250', cumulative: '1250' },
    { id: 'REQ-2', provider: 'A', state: 'CONFIRMED', fee: undefined },
    { id: 'REQ-3', provider: 'B', state: 'RESERVED', fee: '9999' },
    { id: 'REQ-4', provider: 'B', state: 'REJECTED', fee: '8888' },
    { id: 'REQ-5', provider: 'B', state: 'CONFIRMED', fee: '750', cumulative: '750' },
  ]
  const bill = makeBill({ registeredA: '10000', registeredB: '5000', calls })
  const summary = summarizeBill(bill)

  assert.equal(summary.registeredTotal, 15000n)
  assert.equal(summary.calls.total, 5)
  assert.equal(summary.calls.confirmedCount, 3)
  assert.equal(summary.calls.feeCount, 2)
  assert.equal(summary.calls.missingFeeCount, 1)
  assert.equal(summary.calls.feeTotal, 2000n)
  assert.equal(summary.providers[0].callFee, 1250n)
  assert.equal(summary.providers[1].callFee, 750n)

  const noFee = summarizeCalls([{ id: 'REQ-6', state: 'CONFIRMED' }])
  assert.equal(noFee.feeTotal, null)
  const zeroFee = summarizeCalls([{ id: 'REQ-7', state: 'CONFIRMED', fee: '0' }])
  assert.equal(zeroFee.feeTotal, 0n)
  assert.equal(formatToken(zeroFee.feeTotal), '0.00')
})

test('callStatus 与 filterBillCalls 正确反映状态、服务商与日期筛选', () => {
  const bill = makeBill({ phase: 'CLOSED', settledA: '2000', settledB: undefined })
  assert.equal(callStatus({ id: '1', provider: 'A', state: 'CONFIRMED', cumulative: '2000' }, bill), '已结算')
  assert.equal(callStatus({ id: '2', provider: 'A', state: 'CONFIRMED', cumulative: '2500' }, bill), '已过期')
  assert.equal(callStatus({ id: '3', provider: 'B', state: 'CONFIRMED', cumulative: '500' }, bill), '已登记')
  assert.equal(callStatus({ id: '4', provider: 'A', state: 'RESERVED' }, bill), '待核对')
  assert.equal(callStatus({ id: '5', provider: 'A', state: 'REJECTED' }, bill), '预留失败')

  const calls: Entry[] = [
    { id: 'C1', provider: 'A', state: 'CONFIRMED', fee: '100', at: new Date(2026, 11, 10, 9, 0).getTime() },
    { id: 'C2', provider: 'B', state: 'CONFIRMED', fee: '200', at: new Date(2026, 11, 15, 12, 0).getTime() },
    { id: 'C3', provider: 'A', state: 'CONFIRMED', fee: '300' },
  ]
  assert.deepEqual(filterBillCalls(calls, { provider: 'A', from: '', to: '' }).map(c => c.id), ['C1', 'C3'])
  assert.deepEqual(filterBillCalls(calls, { provider: '', from: '2026-12-12', to: '2026-12-20' }).map(c => c.id), ['C2'])
  assert.deepEqual(filterBillCalls(calls, { provider: '', from: '2026-12-20', to: '2026-12-10' }), [])
})

test('csvCell 与 buildBillCsv 过滤公式注入并完整保留大数精度', () => {
  assert.equal(csvCell('=SUM(A1:A2)'), `"'=SUM(A1:A2)"`)
  assert.equal(csvCell('+cmd'), `"'+cmd"`)
  assert.equal(csvCell('-1+2'), `"'-1+2"`)
  assert.equal(csvCell('@HYPERLINK("x")'), `"'@HYPERLINK(""x"")"`)
  assert.equal(csvCell('  =1+1'), `"'  =1+1"`)
  assert.equal(csvCell('\t=1+1'), `"'\t=1+1"`)
  assert.equal(csvCell('正常"文本",A'), `"正常""文本"",A"`)

  const bill = makeBill({
    runId: '=evil-run',
    device: '@office-mac',
    registeredA: '900719925474099312',
    registeredB: '100',
    calls: [{
      id: '+REQ-1',
      provider: 'A',
      at: Date.UTC(2026, 11, 20, 8, 0, 0),
      units: '12',
      unitPrice: '50',
      limit: '1000',
      fee: '900719925474099312',
      nonce: '7',
      cumulative: '900719925474099312',
      state: 'CONFIRMED',
      digest: '-0xdeadbeef',
    }],
    transfers: [{ provider: 'A', amount: '900719925474099312', at: Date.UTC(2026, 11, 20, 9, 0, 0) }],
  })

  const csv = buildBillCsv(bill)
  assert.ok(csv.startsWith('\uFEFF'))
  assert.ok(csv.includes(`"'=evil-run"`))
  assert.ok(csv.includes(`"'@office-mac"`))
  assert.ok(csv.includes(`"'+REQ-1"`))
  assert.ok(!csv.includes('deadbeef'))
  assert.ok(csv.includes('"9007199254740994.12"'))
  assert.ok(csv.includes('"900719925474099412"'))
  assert.ok(csv.includes('"9007199254740993.12"'))
  assert.ok(csv.includes('演示结算时间'))
  assert.equal(billCsvName(bill), 'apivault-evil-run-epoch-2.csv')
})

test('syncStatusInfo 覆盖访客、已登录与离线状态', () => {
  const base: Pick<Cloud, 'user' | 'loading' | 'unavailable' | 'syncing' | 'syncError' | 'error' | 'lastSync' | 'pending' | 'guestCount'> = {
    user: null,
    loading: false,
    unavailable: false,
    syncing: false,
    syncError: '',
    error: '',
    pending: 0,
    guestCount: 2,
  }
  const guest = syncStatusInfo(base)
  assert.equal(guest.badge, '访客模式')
  assert.equal(guest.canSync, false)
  assert.ok(guest.detail.includes('2 份本地账单'))
  const full = syncStatusInfo({ ...base, syncError: '本机未能保存账单' })
  assert.equal(full.warn, true)
  assert.match(full.title, /导出/)
  assert.equal(full.detail, '本机未能保存账单')

  const logged = syncStatusInfo({
    ...base,
    user: { id: 'u1', username: 'alice', displayName: '小爱', createdAt: 1 },
    pending: 3,
    lastSync: Date.UTC(2026, 11, 20, 10, 0, 0),
  })
  assert.equal(logged.badge, '待同步')
  assert.equal(logged.canSync, true)
  assert.equal(logged.title, '小爱')
  assert.ok(logged.detail.includes('3 份本地变动'))

  const offline = syncStatusInfo({ ...base, unavailable: true })
  assert.equal(offline.badge, '同步离线')
  assert.equal(offline.canSync, false)
  assert.equal(offline.warn, true)
})
