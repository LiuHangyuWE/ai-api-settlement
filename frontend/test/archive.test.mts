import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Archive, prefix } from '../src/archive.mts'
import { accountServer } from '../server/app.mts'
import type { SyncResult } from '../src/accountApi.mts'
import type { Statement } from '../src/accountTypes.mts'
import { emptyDemo, runDemo, seedDemo } from '../src/demo.mts'

class LocalStorage {
  entries = new Map<string, string>()
  get length() { return this.entries.size }
  key(i: number) { return [...this.entries.keys()][i] ?? null }
  getItem(key: string) { return this.entries.get(key) ?? null }
  setItem(key: string, text: string) { this.entries.set(key, text) }
}

test('历史账单 · 访客旧版回执迁移、重开与重置分开归档，私有空间互不覆盖', () => {
  const storage = new LocalStorage()
  const demo = seedDemo()
  const m = demo.manifest
  const legacyKey = ['apivault.receipts', m.chainId, m.vault, 'prior', m.user, '2'].join('.')
  storage.setItem(legacyKey, JSON.stringify([{ id: 'old', state: 'CONFIRMED', digest: 'ignored', retryAllowed: true }]))
  const guest = new Archive('本机', undefined, storage)
  assert.equal(guest.bills.length, 1)
  assert.equal(guest.bills[0].phase, null)
  assert.deepEqual(guest.bills[0].calls, [{ id: 'old', state: 'CONFIRMED' }])
  assert.equal(guest.capture(demo), true)
  assert.equal(guest.capture(demo), false)
  const closed = runDemo(runDemo(demo, { type: 'prepare' }), { type: 'close' })
  guest.capture(closed)
  guest.capture(runDemo(closed, { type: 'open', balance: '5500' }))
  guest.capture(emptyDemo(), true)
  const restored = new Archive('本机', undefined, storage)
  assert.equal(restored.bills.length, 4)
  assert.equal(restored.bills.find(b => b.phase === 'CLOSED')?.refund, '6240')
  const member = new Archive('本机', 'member', storage)
  assert.equal(member.bills.length, 0)
  member.importCopies(member.guestCopies())
  assert.equal(member.pending.length, 4)
  assert(member.bills.every(b => b.imported))
  assert(!guest.bills.some(b => b.imported))
  assert.equal(member.guestCopies().length, 0)
  assert.equal(new Archive('本机', 'another', storage).bills.length, 0)
  assert.equal(guest.pending.length, 0)
  assert.notEqual(prefix('member'), prefix())
})

test('本机空间不足时提示导出，其他标签页的变动不覆盖内存中的新账单', async () => {
  const store = new LocalStorage()
  const guest = new Archive('访客浏览器', undefined, store)
  guest.capture(emptyDemo())
  store.setItem = () => { throw new Error('QuotaExceededError') }
  guest.capture(seedDemo())
  assert.match(guest.warning, /导出/)
  guest.read()
  assert.equal(guest.bills[0].calls.length, 28)
  assert.equal(guest.capture(seedDemo(), true), true)
  assert.equal(guest.bills.length, 2)
  const member = new Archive('本机', 'member', store)
  member.capture(seedDemo())
  assert.equal(member.pending.length, 1)
  await member.sync(async (_, sent) => ({ cursor: 1, more: false, changes: sent, accepted: sent }))
  assert.equal(member.pending.length, 0)
  assert.equal(member.bills.length, 1)
})

test('同步中的后续更改及离线写入，刷新后仍待发送', async () => {
  const store = new LocalStorage()
  const a = new Archive('A', 'u1', store)
  a.capture(emptyDemo())
  await a.sync(async (_, [sent]) => {
    a.capture(seedDemo())
    return { cursor: 1, more: false, changes: [sent], accepted: [sent] }
  })
  assert.equal(a.pending.length, 1)
  await assert.rejects(a.sync(async () => { throw new Error('offline') }))
  const restored = new Archive('A', 'u1', store)
  assert.equal(restored.pending[0].bill.calls.length, 28)
  await restored.sync(async (_, sent) => ({ cursor: 2, more: false, changes: sent, accepted: sent }))
  assert.equal(restored.pending.length, 0)
})

test('实测 HTTP 与独立 SQLite · 两台设备交叉同步、服务重启、撤销和账户隔离', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apivault-accounts-'))
  const file = join(dir, 'accounts.sqlite')
  let server = accountServer(file)
  let url = await server.listen({ host: '127.0.0.1', port: 0 })
  t.after(async () => { await server.close(); await rm(dir, { recursive: true, force: true }) })
  async function call(route: string, body: object, cookie = '', id = '', origin = url) {
    return fetch(url + '/api/' + route, {
      method: 'POST', headers: { cookie, 'x-apivault': '1', 'x-account-id': id, origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }
  const testUser = { username: 'testuser', displayName: '测试', password: crypto.randomUUID() }
  async function connect(device: string, register: boolean, profile = testUser) {
    const res = await call(register ? 'register' : 'login', { ...profile, device })
    assert.equal(res.status, 200)
    const cookie = res.headers.getSetCookie()[0].split(';')[0]
    const { user, devices } = await res.json()
    const store = new LocalStorage()
    const archive = new Archive(device, user.id, store)
    const exchange = async (since: number, bills: Statement[]) => {
      const response = await call('sync', { since, bills }, cookie, user.id)
      assert.equal(response.status, 200)
      return await response.json() as SyncResult
    }
    return { archive, user, cookie, devices, sync: () => archive.sync(exchange) }
  }
  const a = await connect('A', true)
  const b = await connect('B', false)
  assert.equal(b.devices.length, 2)
  assert.equal((await call('sync', {}, a.cookie, a.user.id, 'https://example.invalid')).status, 403)
  a.archive.capture(seedDemo())
  b.archive.capture(emptyDemo('2'))
  await Promise.all([a.sync(), b.sync()])
  await Promise.all([a.sync(), b.sync()])
  for (const { archive } of [a, b]) {
    assert.equal(archive.bills.length, 2)
    assert.equal(archive.pending.length, 0)
    assert.equal(archive.bills.find(bill => bill.device === 'A')?.calls.length, 28)
  }
  await server.close()
  server = accountServer(file)
  url = await server.listen({ host: '127.0.0.1', port: 0 })
  const after = await call('sync', { since: 0, bills: [] }, b.cookie, b.user.id)
  assert.equal((await after.json()).changes.length, 2)
  const other = await connect('C', true, { ...testUser, username: 'another' })
  await other.sync()
  assert.equal(other.archive.bills.length, 0)
  assert.equal((await call('revoke', { id: a.devices[0].id }, b.cookie, b.user.id)).status, 200)
  assert.equal((await call('sync', { since: 0, bills: [] }, a.cookie, a.user.id)).status, 401)
  await b.sync()
})

test('共享站点 · 同源登录、仅 HTTPS 会话、大于普通表单上限的账单及来源标签', async t => {
  const origin = 'https://apivault.example'
  const app = accountServer(':memory:', origin)
  t.after(() => app.close())
  const headers = { origin, 'x-apivault': '1' }
  const reg = await app.inject({ method: 'POST', url: '/api/register', headers,
    payload: { username: 'test_site', displayName: '测试', device: '测试设备', password: crypto.randomUUID() } })
  assert.equal(reg.statusCode, 200)
  const firstCookie = String(reg.headers['set-cookie'])
  assert.match(firstCookie, /; Secure/)
  assert.match(firstCookie, /Path=\/api/)
  const guest = new Archive('guest', undefined, new LocalStorage())
  const demo = seedDemo()
  demo.calls = Array.from({ length: 256 }, (_, i) => ({ ...demo.calls[0], id: 'item-' + i }))
  guest.capture(demo)
  const member = new Archive('phone', reg.json().user.id, new LocalStorage())
  member.importCopies(guest.bills)
  await member.sync(async (since, bills) => {
    assert(Buffer.byteLength(JSON.stringify(bills)) > 16384)
    const response = await app.inject({ method: 'POST', url: '/api/sync',
      headers: { ...headers, cookie: firstCookie.split(';')[0], 'x-account-id': reg.json().user.id },
      payload: { since, bills } })
    assert.equal(response.statusCode, 200)
    const result = response.json<SyncResult>()
    assert.equal(result.changes[0].imported, true)
    assert.equal(result.changes[0].calls.length, 256)
    return result
  })
})
