import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import Fastify from 'fastify'
import { registerSync } from '../server/sync.mts'
import type { Profile, Statement } from '../src/accountTypes.mts'

type SyncRes = { accepted: Statement[]; changes: Statement[]; cursor: number; more: boolean }

const USERS = new Map<string, Profile>([
  ['u1', { id: 'u1', username: 'alice', displayName: 'Alice', createdAt: 1_700_000_000_000 }],
  ['u2', { id: 'u2', username: 'bob', displayName: 'Bob', createdAt: 1_700_000_000_000 }],
])

const makeBill = (over: Partial<Statement> = {}): Statement => ({
  id: randomUUID(), source: 'gateway', runId: 'run-1', chainId: '31337',
  vault: '0x1111111111111111111111111111111111111111', user: '0x2222222222222222222222222222222222222222',
  epoch: '1', updatedAt: 1_700_000_000_000, phase: 'ACTIVE', device: 'dev-a', calls: [], transfers: [], ...over,
})

function createEnv() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON; CREATE TABLE users (id TEXT PRIMARY KEY)')
  for (const id of USERS.keys()) db.prepare('INSERT INTO users (id) VALUES (?)').run(id)
  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => {
    const code = typeof (err as { statusCode?: unknown }).statusCode === 'number' ? (err as { statusCode: number }).statusCode : 500
    reply.code(code).send({ message: err instanceof Error ? err.message : String(err) })
  })
  registerSync(app, db, (req) => {
    const user = typeof req.headers['x-user'] === 'string' ? USERS.get(req.headers['x-user']) : undefined
    if (!user) throw Object.assign(new Error('未认证'), { statusCode: 401 })
    return user
  })
  const sync = (uid: string | null, payload: object) => app.inject({
    method: 'POST', url: '/api/sync', headers: uid ? { 'x-user': uid } : {}, payload,
  })
  return { sync, close: async () => { await app.close(); db.close() } }
}

test('双设备合并与账户隔离', async (t) => {
  const env = createEnv(); t.after(env.close)
  const a1 = makeBill({ device: 'dev-a', updatedAt: 1_700_000_001_000 })
  const b1 = makeBill({ device: 'dev-b', source: 'demo', runId: 'demo-local', updatedAt: 1_700_000_002_000 })
  const r1 = (await env.sync('u1', { since: 0, bills: [a1] })).json<SyncRes>()
  assert.deepEqual(r1.accepted.map(x => x.id), [a1.id])
  assert.deepEqual(r1.changes.map(x => x.id), [a1.id])
  const r2 = (await env.sync('u1', { since: 0, bills: [b1] })).json<SyncRes>()
  assert.deepEqual(r2.changes.map(x => x.id), [a1.id, b1.id])
  const r3 = (await env.sync('u1', { since: r1.cursor, bills: [] })).json<SyncRes>()
  assert.deepEqual(r3.changes.map(x => x.id), [b1.id])
  assert.equal(r3.cursor, r2.cursor)

  const u2Bill = makeBill({ id: a1.id, device: 'dev-u2', runId: 'run-u2' })
  const u2Res = await env.sync('u2', { since: 0, bills: [u2Bill] })
  assert.equal(u2Res.statusCode, 200)
  assert.deepEqual(u2Res.json<SyncRes>().changes.map(x => x.device), ['dev-u2'])
  assert.deepEqual((await env.sync('u1', { since: r2.cursor, bills: [] })).json<SyncRes>().changes, [])
})

test('幂等、旧版或同时间戳不覆盖与新版更新', async (t) => {
  const env = createEnv(); t.after(env.close)
  const v2 = makeBill({ updatedAt: 1_700_000_002_000, registeredA: '200' })
  const r0 = (await env.sync('u1', { since: 0, bills: [v2] })).json<SyncRes>()
  const saved = r0.accepted[0]
  assert.deepEqual((await env.sync('u1', { since: r0.cursor, bills: [v2] })).json<SyncRes>(), {
    accepted: [saved], changes: [], cursor: r0.cursor, more: false,
  })
  const older = { ...v2, updatedAt: 1_700_000_001_000, registeredA: '100' }
  assert.deepEqual((await env.sync('u1', { since: r0.cursor, bills: [older] })).json<SyncRes>(), {
    accepted: [saved], changes: [], cursor: r0.cursor, more: false,
  })
  const sameTs = { ...v2, registeredA: '999' }
  assert.deepEqual((await env.sync('u1', { since: r0.cursor, bills: [sameTs] })).json<SyncRes>(), {
    accepted: [saved], changes: [], cursor: r0.cursor, more: false,
  })
  const v3 = { ...v2, updatedAt: 1_700_000_003_000, registeredA: '300', phase: 'CLOSED' as const }
  const rNew = (await env.sync('u1', { since: r0.cursor, bills: [v3] })).json<SyncRes>()
  assert.equal(rNew.accepted[0].registeredA, '300')
  assert.deepEqual(rNew.changes, rNew.accepted)
  assert.ok(rNew.cursor > r0.cursor)
  assert.deepEqual((await env.sync('u1', { since: 0, bills: [] })).json<SyncRes>().changes, rNew.accepted)
})

test('拒绝不合法输入与冲突整批回滚', async (t) => {
  const env = createEnv(); t.after(env.close)
  assert.equal((await env.sync(null, { since: 0, bills: [] })).statusCode, 401)
  for (const bad of [
    [], { since: -1, bills: [] }, { since: 1.5, bills: [] }, { since: '0', bills: [] },
    { since: 0, bills: Array.from({ length: 11 }, () => makeBill()) },
    { since: 0, bills: [makeBill({ id: 'not-a-uuid' })] },
  ]) assert.equal((await env.sync('u1', bad)).statusCode, 400)
  const b0 = makeBill()
  assert.equal((await env.sync('u1', { since: 0, bills: [b0, b0] })).statusCode, 400)
  await env.sync('u1', { since: 0, bills: [b0] })
  const extra = makeBill()
  assert.equal((await env.sync('u1', { since: 0, bills: [extra, { ...b0, epoch: '2', updatedAt: b0.updatedAt + 1 }] })).statusCode, 409)
  assert.equal((await env.sync('u1', { since: 0, bills: [extra, { ...b0, device: 'dev-b', updatedAt: b0.updatedAt + 1 }] })).statusCode, 409)
  assert.deepEqual((await env.sync('u1', { since: 0, bills: [] })).json<SyncRes>().changes.map(x => x.id), [b0.id])
})

test('跨页增量拉取无遗漏', async (t) => {
  const env = createEnv(); t.after(env.close)
  const all = Array.from({ length: 28 }, (_, i) => makeBill({ updatedAt: 1_700_000_000_000 + i * 1000 }))
  for (let i = 0; i < all.length; i += 10) assert.equal((await env.sync('u1', { since: 0, bills: all.slice(i, i + 10) })).statusCode, 200)
  const got: string[] = []
  let cursor = 0, more = true, pages = 0
  while (more) {
    const res = (await env.sync('u1', { since: cursor, bills: [] })).json<SyncRes>()
    pages++; got.push(...res.changes.map(x => x.id)); assert.ok(res.cursor > cursor)
    cursor = res.cursor; more = res.more
  }
  assert.equal(pages, 2)
  assert.deepEqual(got, all.map(x => x.id))
  assert.deepEqual((await env.sync('u1', { since: cursor, bills: [] })).json<SyncRes>(), { accepted: [], changes: [], cursor, more: false })
})
