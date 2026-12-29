import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isLedger, readEntries } from '../src/browserState.mts'
import { runDemo, seedDemo } from '../src/demo.mts'
import { afterLookupError, failedReservation, manifestFromFile, parseManifest, reconcileClosed, sendCommand } from '../src/gateway.mts'
import { status } from '../src/model.mts'
import type { Entry } from '../src/model.mts'
import { GatewayError } from '../../protocol/http.ts'
import { fakeGateway } from '../../testing/doubles.ts'
import { sample } from '../../testing/sample.ts'

test('演示账本缓存可复原，损坏的金额、记录和部署信息不进入页面', () => {
  const ledger = seedDemo()
  assert(isLedger(JSON.parse(JSON.stringify(ledger))))
  assert(isLedger(runDemo(ledger, { type: 'prepare' })))
  assert(!isLedger({ ...ledger, account: { ...ledger.account, balance: 'bad' } }))
  assert(!isLedger({ ...ledger, manifest: null }))
  assert(!isLedger({ ...ledger, calls: [null] }))
  assert.deepEqual(readEntries([{}, { id: 'ok', state: 'UNKNOWN' }, { id: 'wrong', state: 'UNKNOWN', limit: '1.2' }]),
    [{ id: 'ok', state: 'UNKNOWN' }])
  assert.deepEqual(readEntries({}), [])
})

test('公开部署文件混入密钥字段时拒绝接入', () => {
  const { manifest } = sample()
  for (const extra of [{privateKey: 'test-only'}, {other: '0x' + '0'.repeat(64)}, { nested: { mnemonic: 'sample' } }]) {
    assert.throws(() => parseManifest(JSON.stringify({ ...manifest, ...extra })), /密钥/)
  }
})

test('接入设置先拒绝私钥文件和超大文件，再解析公开部署，丢弃无关字段', async () => {
  const { manifest } = sample()
  let reads = 0
  const text = async () => {
    reads++
    return JSON.stringify({ ...manifest, other: 'ignored' })
  }
  for (const [name, size] of [['keys.local.json', 512], ['test.log', 21], ['deployment.json', 17000]] as const) {
    await assert.rejects(manifestFromFile({ name, size, text }))
  }
  assert.equal(reads, 0)
  assert.deepEqual(await manifestFromFile({ name: 'deployment.json', size: 512, text }), manifest)
  assert.equal(reads, 1)
})

test('未决预留先查原编号，只有明确未受理可按原参数重试，不能通过缓存继承重试权限', async () => {
  const { account, manifest } = sample()
  const row: Entry = { id: 'req1', provider: 'A', limit: '500', state: 'UNKNOWN' }
  const ledger = { account, manifest, calls: [row], transfers: [], offset: 0 }
  let count = 0
  const gateway = fakeGateway({ reserve: async r => {
    count++
    return { requestId: r.requestId, status: 'RESERVED', digest: null }
  } })
  const retry = (entry: Entry) => sendCommand(gateway, ledger, { type: 'reserve', row: entry })
  await assert.rejects(retry(row), /先查询/)
  ledger.calls = [afterLookupError(row, new TypeError('failed'))]
  await assert.rejects(retry(row), /先查询/)
  const allowed = afterLookupError(row, new GatewayError('NOT_FOUND'))
  ledger.calls = [allowed]
  await assert.rejects(retry({ ...allowed, limit: '600' }), /原参数/)
  await assert.rejects(retry({ ...allowed, provider: 'B' }), /原参数/)
  assert.equal(readEntries([allowed])[0].retryAllowed, undefined)
  assert.equal(failedReservation(allowed, new Error()).retryAllowed, undefined)
  const result = await retry(allowed)
  assert.equal(result.calls[0].state, 'RESERVED')
  assert.equal(result.calls[0].retryAllowed, undefined)
  assert.equal(count, 1)
})

test('网关恢复后核对已清退轮次的未决请求，查询失败时保留原回执', async () => {
  const { account, manifest } = sample()
  const calls: Entry[] = [
    { id: 'a', state: 'RESERVED', provider: 'A', limit: '500' },
    { id: 'b', state: 'AWAITING_SIGNATURE', provider: 'B', limit: '100' },
    { id: 'old', state: 'REJECTED' },
  ]
  const seen: string[] = []
  const gateway = fakeGateway({ lookup: async id => {
    seen.push(id)
    if (id === 'b') throw new GatewayError('RETRY')
    return { requestId: id, status: 'EXPIRED', digest: null }
  } })
  const ledger = { account, manifest, calls, transfers: [], offset: 0 }
  assert.equal(await reconcileClosed(gateway, ledger), ledger)
  assert.deepEqual(seen, [])
  const closed = await reconcileClosed(gateway, { ...ledger, account: { ...account, phase: 'CLOSED', gate: 'CLOSED', available: null } })
  assert.deepEqual(seen, ['a', 'b'])
  assert.equal(closed.calls[0].state, 'EXPIRED')
  assert.equal(closed.calls[1].state, 'AWAITING_SIGNATURE')
  assert.equal(status(closed.calls[1], closed.account), '待核对')
  assert.equal(closed.calls[2], calls[2])
})
