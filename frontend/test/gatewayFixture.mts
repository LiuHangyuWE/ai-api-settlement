import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { GatewayError, mountGateway } from '../../protocol/http.ts'
import type { Account, Receipt } from '../../protocol/v1.ts'
import { sample } from '../../testing/sample.ts'
import { fakeGateway } from '../../testing/doubles.ts'

// 仅用于联调前端。只接受 v1-a-001 及其配套的样例签票。
export function gatewayFixture() {
  const { reservation, manifest, confirmed, a45, account } = sample()
  const server = Fastify()
  const requestId = reservation.requestId
  let current: Account = { ...account, registeredA: '0', available: '10000' }
  let receipt: Receipt | undefined
  function lookup(id: string) {
    if (id !== requestId || !receipt) throw new GatewayError('NOT_FOUND')
    return receipt
  }
  mountGateway(server, fakeGateway({
    async account(user) {
      assert.equal(user, manifest.user)
      return current
    },
    async reserve(input) {
      assert.deepEqual(input, reservation)
      current = { ...current, reserved: '6000', available: '4000' }
      return receipt = { requestId, status: 'RESERVED', digest: null }
    },
    async refuse(id, data) {
      assert.equal(lookup(id).status, 'RESERVED')
      assert.deepEqual(data, { reason: 'DECLINED' })
      current = { ...current, gate: 'PAUSED', available: null }
      return receipt = { requestId, status: 'AWAITING_SIGNATURE', digest: null }
    },
    async confirm(id, data) {
      assert.equal(lookup(id).status, 'AWAITING_SIGNATURE')
      assert.deepEqual(data, { fee: '4500', ticket: a45 })
      current = account
      return receipt = confirmed
    },
    async lookup(id) { return lookup(id) },
    async prepareClose(user, epoch) {
      assert.equal(user, manifest.user)
      assert.equal(epoch, account.epoch)
      current = { ...current, gate: 'CLOSING', available: null }
      return { status: 'READY', list: {
        user, epoch, providerA: manifest.providerA, providerB: manifest.providerB, totalA: '4500', totalB: '0',
      } }
    },
  }))
  return server
}

if (import.meta.main) {
  const server = gatewayFixture()
  const url = await server.listen({ host: '127.0.0.1', port: 3001 })
  const { manifest, reservation, a45 } = sample()
  console.log('仅回放 testing/v1.json 公开样例，不执行真实结算。', url)
  console.log('在接入设置粘贴以下公开部署信息')
  console.log(JSON.stringify(manifest))
  console.log('向服务商 A 预留 60.00，编号用', reservation.requestId)
  console.log('在请求详情报告拒签，然后导入以下确认数据')
  console.log(JSON.stringify({ fee: '4500', ticket: a45 }))
}
