import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sample } from '../../testing/sample.ts'
import { emptyDemo, runDemo, seedDemo } from '../src/demo.mts'
import { metrics } from '../src/model.mts'
import type { Ledger } from '../src/model.mts'
import {
  canRetryReservation, emptyFilters, filterCalls, formatRecordsHash, hasActiveFilters,
  inspectConfirmation, isRecordsHash, localDate, paginateCalls, parseRecordsHash,
  resolveRouteId, summarizeCalls, validDate, verifiedFee,
} from '../src/records.mts'
import type { Entry as RecordEntry } from '../src/model.mts'

test('fixture · 解析与序列化记录路由参数，忽略非法值并保持幂等', () => {
  assert.equal(isRecordsHash('#records'), true)
  assert.equal(isRecordsHash('#records?pending=1'), true)
  assert.equal(isRecordsHash('#records2'), false)
  assert.equal(isRecordsHash('#overview'), false)

  assert.deepEqual(parseRecordsHash('#records'), { filters: emptyFilters(), page: 0 })
  assert.deepEqual(parseRecordsHash('#overview?pending=1'), { filters: emptyFilters(), page: 0 })

  const direct = parseRecordsHash('#records?id=REQ-001&pending=1&provider=A')
  assert.equal(direct.id, 'REQ-001')
  assert.equal(direct.filters.pending, true)
  assert.equal(direct.filters.provider, 'A')
  assert.equal(direct.page, 0)

  const full = {
    id: 'REQ-9',
    page: 2,
    filters: { query: 'REQ', provider: 'B' as const, status: '待结算', pending: false, from: '2026-05-01', to: '2026-05-12' },
  }
  const encoded = formatRecordsHash(full)
  assert.deepEqual(parseRecordsHash(encoded), full)
  assert.equal(formatRecordsHash(parseRecordsHash(encoded)), encoded)

  const clean = formatRecordsHash({ filters: emptyFilters(), page: 0 })
  assert.equal(clean, '#records')

  const dirty = parseRecordsHash('#records?provider=C&pending=0&from=2026-02-30&to=bad&page=0&extra=1')
  assert.deepEqual(dirty, { filters: emptyFilters(), page: 0 })
  assert.equal(parseRecordsHash('#records?page=abc').page, 0)
  assert.equal(parseRecordsHash('#records?page=1').page, 0)
  assert.equal(parseRecordsHash('#records?page=3').page, 2)
})

test('fixture · 本地日期校验与筛选以 row.at 的本地日历日期为准', () => {
  assert.equal(validDate('2026-02-28'), true)
  assert.equal(validDate('2024-02-29'), true)
  assert.equal(validDate('2026-02-29'), false)
  assert.equal(validDate('2026-13-01'), false)
  assert.equal(validDate('2026-5-1'), false)

  const startOfDay = new Date(2026, 4, 10, 0, 0, 1).getTime()
  const endOfDay = new Date(2026, 4, 10, 23, 59, 59).getTime()
  const nextDay = new Date(2026, 4, 11, 0, 0, 0).getTime()
  assert.equal(localDate(startOfDay), '2026-05-10')
  assert.equal(localDate(endOfDay), '2026-05-10')
  assert.equal(localDate(nextDay), '2026-05-11')
  assert.equal(localDate(undefined), '')

  const { account } = sample()
  const rows: RecordEntry[] = [
    { id: 'd1', provider: 'A', at: startOfDay, state: 'CONFIRMED', fee: '100', cumulative: '100' },
    { id: 'd2', provider: 'B', at: endOfDay, state: 'RESERVED', limit: '200' },
    { id: 'd3', provider: 'A', at: nextDay, state: 'CONFIRMED', fee: '300', cumulative: '400' },
    { id: 'ext', state: 'CONFIRMED', digest: '0x' + '1'.repeat(64) },
  ]

  assert.deepEqual(
    filterCalls(rows, account, { ...emptyFilters(), from: '2026-05-10', to: '2026-05-10' }).map(r => r.id),
    ['d1', 'd2'],
  )
  assert.deepEqual(
    filterCalls(rows, account, { ...emptyFilters(), from: '2026-05-11' }).map(r => r.id),
    ['d3'],
  )
  assert.deepEqual(
    filterCalls(rows, account, { ...emptyFilters(), to: '2026-05-10' }).map(r => r.id),
    ['d1', 'd2'],
  )
  assert.deepEqual(
    filterCalls(rows, account, { ...emptyFilters(), from: '2026-05-12', to: '2026-05-10' }),
    [],
  )
  assert.equal(filterCalls(rows, account, emptyFilters()).length, 4)
})

test('fixture · 组合筛选、待处理筛选与分页钳制', () => {
  const base = emptyDemo()
  let ledger = runDemo(base, {
    type: 'invoke',
    order: { id: 'REQ-A1', provider: 'A', units: '10', unitPrice: '100', limit: '1500', mode: 'SIGN' },
  })
  ledger = runDemo(ledger, {
    type: 'invoke',
    order: { id: 'REQ-B1', provider: 'B', units: '5', unitPrice: '100', limit: '800', mode: 'DECLINE' },
  })

  assert.equal(hasActiveFilters(emptyFilters()), false)
  assert.equal(hasActiveFilters({ ...emptyFilters(), pending: true }), true)

  const onlyPending = filterCalls(ledger.calls, ledger.account, { ...emptyFilters(), pending: true })
  assert.deepEqual(onlyPending.map(r => r.id), ['REQ-B1'])

  const providerA = filterCalls(ledger.calls, ledger.account, { ...emptyFilters(), provider: 'A', query: ' req-a ' })
  assert.deepEqual(providerA.map(r => r.id), ['REQ-A1'])

  const paged = paginateCalls(Array.from({ length: 23 }, (_, i) => i), 9, 10)
  assert.equal(paged.pages, 3)
  assert.equal(paged.page, 2)
  assert.deepEqual(paged.items, [20, 21, 22])
})

test('fixture · 筛选摘要只累加可核实的已登记费用，不把未签与未知金额混作全部', () => {
  const rows: RecordEntry[] = [
    { id: 'c1', provider: 'A', state: 'CONFIRMED', fee: '4500', cumulative: '4500' },
    { id: 'c2', provider: 'B', state: 'CONFIRMED', fee: '900719925474099300', cumulative: '900719925474099300' },
    { id: 'c3-unknown-fee', state: 'CONFIRMED', digest: '0x' + '2'.repeat(64) },
    { id: 'p1-declined', provider: 'A', state: 'AWAITING_SIGNATURE', fee: '1200', limit: '2000' },
    { id: 'p2-verifying', provider: 'A', state: 'VERIFYING', fee: '500', limit: '500', cumulative: '5000' },
    { id: 'p3-reserved', provider: 'B', state: 'RESERVED', limit: '1000' },
    { id: 'p4-unknown', provider: 'B', state: 'UNKNOWN', limit: '1000' },
    { id: 'e1-expired', provider: 'A', state: 'EXPIRED', fee: '900', limit: '1000' },
    { id: 'r1-rejected', provider: 'A', state: 'REJECTED', limit: '1000', rejection: 'NO_BUDGET' },
  ]

  assert.equal(verifiedFee(rows[0]), 4500n)
  assert.equal(verifiedFee(rows[2]), null)
  assert.equal(verifiedFee(rows[3]), null)
  assert.equal(verifiedFee(rows[4]), null)
  assert.equal(verifiedFee(rows[7]), null)

  const summary = summarizeCalls(rows)
  assert.equal(summary.total, 9)
  assert.equal(summary.verifiedFee, 900719925474103800n)
  assert.equal(summary.verifiedCount, 2)
  assert.equal(summary.unknownFeeConfirmed, 1)
  assert.equal(summary.pending, 4)

  const demo = seedDemo()
  const demoSummary = summarizeCalls(demo.calls)
  assert.equal(demoSummary.verifiedFee, metrics(demo.account).spent)
  assert.equal(demoSummary.pending, 0)
  assert.equal(demoSummary.unknownFeeConfirmed, 0)
})

test('fixture · 直达请求定位与 UNKNOWN 原号重试门禁', () => {
  const unknownFresh: RecordEntry = { id: 'u1', provider: 'A', limit: '6000', state: 'UNKNOWN' }
  const unknownAllowed: RecordEntry = { ...unknownFresh, id: 'u2', retryAllowed: true }
  const unknownExternal: RecordEntry = { id: 'u3', state: 'UNKNOWN', retryAllowed: true }
  const reserved: RecordEntry = { id: 'r1', provider: 'A', limit: '6000', state: 'RESERVED', retryAllowed: true }

  assert.equal(canRetryReservation(unknownFresh), false)
  assert.equal(canRetryReservation({ ...unknownFresh, retryAllowed: false }), false)
  assert.equal(canRetryReservation(unknownAllowed), true)
  assert.equal(canRetryReservation(unknownExternal), false)
  assert.equal(canRetryReservation({ id: 'u4', provider: 'A', limit: '0', state: 'UNKNOWN', retryAllowed: true }), false)
  assert.equal(canRetryReservation(reserved), false)

  const list = [unknownFresh, reserved]
  assert.deepEqual(resolveRouteId(list, undefined), { kind: 'none' })
  assert.deepEqual(resolveRouteId(list, 'r1'), { kind: 'found', row: reserved })
  assert.deepEqual(resolveRouteId(list, 'v1-a-001'), { kind: 'missing', id: 'v1-a-001', canLookup: true })
  assert.deepEqual(resolveRouteId(list, 'bad id!'), { kind: 'missing', id: 'bad id!', canLookup: false })
})

test('fixture · 导入签票预检沿用 parseConfirmation，预览关键金额且不暴露签名', () => {
  const { manifest, account, a45, b15 } = sample()
  const ledger: Ledger = {
    manifest,
    account: { ...account, registeredA: '0', available: '4000', reserved: '6000' },
    calls: [],
    transfers: [],
    offset: 0,
  }
  const row: RecordEntry = { id: 'v1-a-001', provider: 'A', limit: '6000', state: 'AWAITING_SIGNATURE' }

  assert.deepEqual(inspectConfirmation('   ', ledger, row), { state: 'empty' })

  const badJson = inspectConfirmation('{', ledger, row)
  assert.equal(badJson.state, 'invalid')

  const wrongProvider = inspectConfirmation(JSON.stringify({ fee: '1500', ticket: b15 }), ledger, row)
  assert.equal(wrongProvider.state, 'invalid')
  if (wrongProvider.state === 'invalid') {
    assert.equal(wrongProvider.error.includes(b15.signature), false)
  }

  const overLimit = inspectConfirmation(JSON.stringify({ fee: '4500', ticket: a45 }), ledger, { ...row, limit: '4000' })
  assert.equal(overLimit.state, 'invalid')

  const ok = inspectConfirmation(JSON.stringify({ fee: '4500', ticket: a45 }), ledger, row)
  assert.equal(ok.state, 'ready')
  if (ok.state === 'ready') {
    assert.equal(ok.preview.fee, '4500')
    assert.equal(ok.preview.limit, '6000')
    assert.equal(ok.preview.release, '1500')
    assert.equal(ok.preview.nonce, '1')
    assert.equal(ok.preview.cumulativeAmount, '4500')
    assert.equal(ok.preview.registeredBefore, '0')
    assert.equal(ok.preview.expectedCumulative, '4500')
    assert.equal(ok.preview.deltaMatches, true)
    assert.equal(JSON.stringify(ok.preview).includes(a45.signature), false)
  }

  const staleSnapshot: Ledger = { ...ledger, account: { ...ledger.account, registeredA: '4500' } }
  const recheck = inspectConfirmation(JSON.stringify({ fee: '4500', ticket: a45 }), staleSnapshot, row)
  assert.equal(recheck.state, 'ready')
  if (recheck.state === 'ready') {
    assert.equal(recheck.preview.deltaMatches, false)
    assert.equal(recheck.preview.expectedCumulative, '9000')
  }
})
