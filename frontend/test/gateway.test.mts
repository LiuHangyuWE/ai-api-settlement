import { test } from 'node:test'
import assert from 'node:assert/strict'
import { httpGateway, GatewayError } from '../../protocol/http.ts'
import { sample } from '../../testing/sample.ts'
import { fakeGateway } from '../../testing/doubles.ts'
import type { Entry, Ledger } from '../src/model.mts'
import { failedReservation, loadAccount, parseConfirmation, parseManifest, sendCommand } from '../src/gateway.mts'
import { gatewayFixture } from './gatewayFixture.mts'

test('fixture · 区分最终拒绝和未知结果，保留待核对的原编号', () => {
  const row: Entry = { id: 'api-1', state: 'UNKNOWN', limit: '1000', provider: 'A' }
  const refused = failedReservation(row, new GatewayError('NO_BUDGET'))
  assert.equal(refused.state, 'REJECTED')
  assert.match(refused.rejection!, /NO_BUDGET/)
  assert.deepEqual(failedReservation(row, new GatewayError('RETRY')), row)
  assert.deepEqual(failedReservation(row, new TypeError('network error')), row)
})

test('fixture · 通过 HTTP 访问六个 v1 接口，收到真实状态码并保留网关摘要', async t => {
  const { manifest, a45, confirmed, reservation } = sample()
  const server = gatewayFixture()
  const gateway = httpGateway(await server.listen({ host: '127.0.0.1', port: 0 }))
  t.after(() => server.close())
  const account = await loadAccount(gateway, manifest)
  let s: Ledger = { account, manifest, calls: [], transfers: [], offset: 0 }
  const row: Entry = { id: reservation.requestId, provider: 'A', state: 'UNKNOWN', limit: '6000' }
  await assert.rejects(sendCommand(gateway, s, { type: 'lookup', row }),
    e => e instanceof GatewayError && e.code === 'NOT_FOUND')
  s = await sendCommand(gateway, s, { type: 'reserve', row })
  assert.equal(s.calls[0].state, 'RESERVED')
  assert.equal((await loadAccount(gateway, manifest)).available, '4000')
  s = await sendCommand(gateway, s, { type: 'refuse', row: s.calls[0] })
  assert.equal(s.calls[0].state, 'AWAITING_SIGNATURE')
  assert.equal((await loadAccount(gateway, manifest)).available, null)
  const data = parseConfirmation(JSON.stringify({ fee: '4500', ticket: a45 }), s, s.calls[0])
  s = await sendCommand(gateway, s, { type: 'confirm', row: s.calls[0], data })
  s = await sendCommand(gateway, s, { type: 'lookup', row: s.calls[0] })
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0].digest, confirmed.digest)
  assert.equal(s.calls[0].cumulative, '4500')
  assert(!JSON.stringify(s).includes(a45.signature))
  assert.equal((await loadAccount(gateway, manifest)).available, '5500')
  s = await sendCommand(gateway, s, { type: 'prepare' })
  assert.equal(s.preparation?.status, 'READY')
  assert.equal((await loadAccount(gateway, manifest)).gate, 'CLOSING')
})

test('fixture · 无效部署、重复服务商和不同身份的票据不能提交', () => {
  const { manifest, account, b15, a45 } = sample()
  const parse = (m: unknown) => parseManifest(JSON.stringify(m))
  assert.deepEqual(parse({ ...manifest, key: 'ignored' }), manifest)
  assert.throws(() => parse({ session: 'secret' }))
  assert.throws(() => parse({ ...manifest, providerB: manifest.providerA.toLowerCase() }))
  const ledger = { manifest, account, calls: [], transfers: [], offset: 0 }
  const row: Entry = { id: 'id', state: 'RESERVED', provider: 'A', limit: '4000' }
  assert.throws(() => parseConfirmation(JSON.stringify({ fee: '1500', ticket: b15 }), ledger, row))
  assert.throws(() => parseConfirmation(JSON.stringify({ fee: '4500', ticket: a45 }), ledger, row))
})

test('fixture · 拒绝错误运行编号、过期快照和不可用状态下的旧额度', async () => {
  const { account, manifest } = sample()
  for (const patch of [
    { runId: 'wrong' }, { available: '00' }, { available: '5501' }, { settledB: '100' },
    { blockNumber: '1' }, { gate: 'UNAVAILABLE' as const }, { phase: 'FROZEN' as const },
  ]) {
    const gateway = fakeGateway({ account: async () => ({ ...account, ...patch }) })
    await assert.rejects(loadAccount(gateway, manifest, account))
  }
  const paused = fakeGateway({ account: async () => ({ ...account, available: null, gate: 'PAUSED' }) })
  assert.equal((await loadAccount(paused, manifest)).available, null)
})
