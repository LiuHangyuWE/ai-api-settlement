import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import Fastify from 'fastify'
import type { Device, Profile } from '../src/accountTypes.mts'
import { registerAuth } from '../server/auth.mts'

type AuthPayload = { user: Profile | null; devices: Device[] }
type ErrPayload = { message: string }

function createHarness(secure = false) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => {
    const status = typeof (err as { statusCode?: unknown }).statusCode === 'number'
      ? (err as { statusCode: number }).statusCode
      : 500
    reply.code(status).send({ message: err instanceof Error ? err.message : '请求失败' })
  })
  const { requireUser } = registerAuth(app, db, secure)
  app.get('/api/sync-read', (req) => ({ user: requireUser(req) }))
  app.post('/api/sync-write', (req) => ({ user: requireUser(req) }))
  const close = async () => {
    await app.close()
    db.close()
  }
  return { app, db, close }
}

function getSetCookie(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie']
  if (Array.isArray(raw)) return typeof raw[0] === 'string' ? raw[0] : ''
  return typeof raw === 'string' ? raw : ''
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0] ?? ''
}

function cookieValue(setCookie: string): string {
  const pair = cookiePair(setCookie)
  return pair.slice(pair.indexOf('=') + 1)
}

test('未登录访问 GET /api/me 与受保护路由', async () => {
  const { app, close } = createHarness(false)
  try {
    const me = await app.inject({ method: 'GET', url: '/api/me' })
    assert.equal(me.statusCode, 200)
    assert.deepEqual(me.json<AuthPayload>(), { user: null, devices: [] })

    const fakeMe = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { cookie: 'av_session=invalid_token_value_123456789012345678901234' },
    })
    assert.equal(fakeMe.statusCode, 200)
    assert.deepEqual(fakeMe.json<AuthPayload>(), { user: null, devices: [] })
    assert.match(getSetCookie(fakeMe.headers), /Max-Age=0/)

    for (const req of [
      { method: 'GET' as const, url: '/api/sync-read' },
      { method: 'POST' as const, url: '/api/sync-write', payload: {} },
      { method: 'POST' as const, url: '/api/profile', payload: { displayName: '游客' } },
      { method: 'POST' as const, url: '/api/password', payload: { oldPassword: 'TestPassword!1', password: 'TestPassword!2' } },
      { method: 'POST' as const, url: '/api/revoke', payload: { id: 'dev-1' } },
      { method: 'POST' as const, url: '/api/logout', payload: {} },
    ]) {
      const res = await app.inject(req)
      assert.equal(res.statusCode, 401)
      assert.equal(res.json<ErrPayload>().message, '请重新登录')
    }
  } finally {
    await close()
  }
})

test('注册规范化、自动登录、Cookie 属性、仅存摘要与防重复注册', async () => {
  const { app, db, close } = createHarness(true)
  try {
    const password = '  Keep Space Pass 2026!  '
    const reg = await app.inject({
      method: 'POST',
      url: '/api/register',
      payload: {
        username: '  Alice_01  ',
        password,
        displayName: '  爱丽丝  ',
        device: '  Desk Browser  ',
      },
    })
    assert.equal(reg.statusCode, 200)
    const body = reg.json<AuthPayload>()
    assert.ok(body.user)
    assert.equal(body.user.username, 'alice_01')
    assert.equal(body.user.displayName, '爱丽丝')
    assert.equal(body.devices.length, 1)
    assert.equal(body.devices[0].name, 'Desk Browser')
    assert.equal(body.devices[0].current, true)
    assert.equal(body.devices[0].expiresAt - body.devices[0].createdAt, 7 * 24 * 60 * 60 * 1000)

    const setCookie = getSetCookie(reg.headers)
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /SameSite=Strict/)
    assert.match(setCookie, /Path=\/api/)
    assert.match(setCookie, /Max-Age=604800/)
    assert.match(setCookie, /Secure/)

    const rawToken = cookieValue(setCookie)
    const userRow = db.prepare('SELECT id, username, password_hash FROM users WHERE id = ?').get(body.user.id)
    assert.ok(userRow)
    assert.equal(userRow.username, 'alice_01')
    assert.match(String(userRow.password_hash), /^scrypt\$/)
    assert.ok(!String(userRow.password_hash).includes(password))

    const sessRow = db.prepare('SELECT id, token_hash FROM sessions WHERE id = ?').get(body.devices[0].id)
    assert.ok(sessRow)
    assert.notEqual(String(sessRow.token_hash), rawToken)
    assert.notEqual(String(sessRow.id), rawToken)
    assert.notEqual(String(sessRow.id), String(sessRow.token_hash))

    const me = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { cookie: cookiePair(setCookie) },
    })
    assert.equal(me.statusCode, 200)
    assert.equal(me.json<AuthPayload>().user?.id, body.user.id)

    const dup = await app.inject({
      method: 'POST',
      url: '/api/register',
      payload: {
        username: 'ALICE_01',
        password: 'AnotherPassword!123',
        displayName: '重名',
        device: 'Phone',
      },
    })
    assert.equal(dup.statusCode, 409)

    const trimmedPwdLogin = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: {
        username: 'alice_01',
        password: password.trim(),
        device: 'Phone',
      },
    })
    assert.equal(trimmedPwdLogin.statusCode, 401)
  } finally {
    await close()
  }
})

test('secure=false 不下发 Secure 属性且支持多设备登录与独立注销', async () => {
  const { app, close } = createHarness(false)
  try {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/register',
      payload: {
        username: 'bob_dev',
        password: 'SynthPass!202601',
        displayName: '鲍勃',
        device: 'Laptop',
      },
    })
    assert.equal(reg.statusCode, 200)
    const setCookie1 = getSetCookie(reg.headers)
    assert.ok(!setCookie1.includes('Secure'))
    const cookie1 = cookiePair(setCookie1)
    const userId = reg.json<AuthPayload>().user!.id

    const login2 = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: {
        username: 'BOB_DEV',
        password: 'SynthPass!202601',
        device: 'Tablet',
      },
    })
    assert.equal(login2.statusCode, 200)
    const cookie2 = cookiePair(getSetCookie(login2.headers))
    const login2Body = login2.json<AuthPayload>()
    assert.equal(login2Body.devices.length, 2)
    assert.equal(login2Body.devices.filter((d) => d.current).length, 1)
    assert.equal(login2Body.devices.find((d) => d.current)?.name, 'Tablet')

    const logoutNoHdr = await app.inject({
      method: 'POST',
      url: '/api/logout',
      headers: { cookie: cookie1 },
      payload: {},
    })
    assert.equal(logoutNoHdr.statusCode, 400)

    const logout1 = await app.inject({
      method: 'POST',
      url: '/api/logout',
      headers: { cookie: cookie1, 'x-account-id': userId },
      payload: {},
    })
    assert.equal(logout1.statusCode, 200)
    assert.deepEqual(logout1.json<AuthPayload>(), { user: null, devices: [] })
    assert.match(getSetCookie(logout1.headers), /Max-Age=0/)

    const me1 = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: cookie1 } })
    assert.deepEqual(me1.json<AuthPayload>(), { user: null, devices: [] })

    const sync1 = await app.inject({
      method: 'GET',
      url: '/api/sync-read',
      headers: { cookie: cookie1, 'x-account-id': userId },
    })
    assert.equal(sync1.statusCode, 401)

    const me2 = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: cookie2 } })
    assert.equal(me2.statusCode, 200)
    assert.equal(me2.json<AuthPayload>().user?.id, userId)
    assert.equal(me2.json<AuthPayload>().devices.length, 1)
    assert.equal(me2.json<AuthPayload>().devices[0].name, 'Tablet')
  } finally {
    await close()
  }
})

test('跨标签 x-account-id 校验、修改显示名与跨用户设备撤销隔离', async () => {
  const { app, close } = createHarness(false)
  try {
    const regA = await app.inject({
      method: 'POST',
      url: '/api/register',
      payload: { username: 'user_a', password: 'AlphaPassword!1', displayName: '用户甲', device: 'A-1' },
    })
    const cookieA1 = cookiePair(getSetCookie(regA.headers))
    const userA = regA.json<AuthPayload>().user!
    const devA1 = regA.json<AuthPayload>().devices[0].id

    const loginA2 = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'user_a', password: 'AlphaPassword!1', device: 'A-2' },
    })
    const cookieA2 = cookiePair(getSetCookie(loginA2.headers))
    const devA2 = loginA2.json<AuthPayload>().devices.find((d) => d.current)!.id

    const regB = await app.inject({
      method: 'POST',
      url: '/api/register',
      payload: { username: 'user_b', password: 'BetaPassword!2', displayName: '用户乙', device: 'B-1' },
    })
    const cookieB = cookiePair(getSetCookie(regB.headers))
    const userB = regB.json<AuthPayload>().user!

    const syncMissing = await app.inject({ method: 'GET', url: '/api/sync-read', headers: { cookie: cookieA1 } })
    assert.equal(syncMissing.statusCode, 400)

    const syncMismatch = await app.inject({
      method: 'POST',
      url: '/api/sync-write',
      headers: { cookie: cookieA1, 'x-account-id': userB.id },
      payload: {},
    })
    assert.equal(syncMismatch.statusCode, 409)

    const syncOk = await app.inject({
      method: 'GET',
      url: '/api/sync-read',
      headers: { cookie: cookieA1, 'x-account-id': userA.id },
    })
    assert.equal(syncOk.statusCode, 200)
    assert.equal(syncOk.json<{ user: Profile }>().user.id, userA.id)

    const badProfile = await app.inject({
      method: 'POST',
      url: '/api/profile',
      headers: { cookie: cookieA1, 'x-account-id': userB.id },
      payload: { displayName: '误改名称' },
    })
    assert.equal(badProfile.statusCode, 409)

    const okProfile = await app.inject({
      method: 'POST',
      url: '/api/profile',
      headers: { cookie: cookieA1, 'x-account-id': userA.id },
      payload: { displayName: '  新名字甲  ' },
    })
    assert.equal(okProfile.statusCode, 200)
    assert.equal(okProfile.json<AuthPayload>().user?.displayName, '新名字甲')

    const revokeSelf = await app.inject({
      method: 'POST',
      url: '/api/revoke',
      headers: { cookie: cookieA2, 'x-account-id': userA.id },
      payload: { id: devA2 },
    })
    assert.equal(revokeSelf.statusCode, 400)

    const crossRevoke = await app.inject({
      method: 'POST',
      url: '/api/revoke',
      headers: { cookie: cookieB, 'x-account-id': userB.id },
      payload: { id: devA1 },
    })
    assert.equal(crossRevoke.statusCode, 404)

    const revokeOther = await app.inject({
      method: 'POST',
      url: '/api/revoke',
      headers: { cookie: cookieA2, 'x-account-id': userA.id },
      payload: { id: devA1 },
    })
    assert.equal(revokeOther.statusCode, 200)
    assert.equal(revokeOther.json<AuthPayload>().devices.length, 1)
    assert.equal(revokeOther.json<AuthPayload>().devices[0].id, devA2)

    const revokedCheck = await app.inject({
      method: 'GET',
      url: '/api/sync-read',
      headers: { cookie: cookieA1, 'x-account-id': userA.id },
    })
    assert.equal(revokedCheck.statusCode, 401)
  } finally {
    await close()
  }
})

test('修改密码验证旧密码、撤销其他设备并轮换当前会话', async () => {
  const { app, close } = createHarness(false)
  try {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/register',
      payload: { username: 'carol_03', password: 'OldPassword!2026', displayName: '卡罗尔', device: 'Main-PC' },
    })
    const oldCookie1 = cookiePair(getSetCookie(reg.headers))
    const userId = reg.json<AuthPayload>().user!.id

    const login2 = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'carol_03', password: 'OldPassword!2026', device: 'Spare-Phone' },
    })
    const cookie2 = cookiePair(getSetCookie(login2.headers))

    const wrongOld = await app.inject({
      method: 'POST',
      url: '/api/password',
      headers: { cookie: oldCookie1, 'x-account-id': userId },
      payload: { oldPassword: 'WrongPassword!99', password: 'NewPassword!2026' },
    })
    assert.equal(wrongOld.statusCode, 401)

    const change = await app.inject({
      method: 'POST',
      url: '/api/password',
      headers: { cookie: oldCookie1, 'x-account-id': userId },
      payload: { oldPassword: 'OldPassword!2026', password: 'NewPassword!2026' },
    })
    assert.equal(change.statusCode, 200)
    const rotatedCookie = cookiePair(getSetCookie(change.headers))
    assert.notEqual(rotatedCookie, oldCookie1)
    const changedBody = change.json<AuthPayload>()
    assert.equal(changedBody.devices.length, 1)
    assert.equal(changedBody.devices[0].current, true)
    assert.equal(changedBody.devices[0].name, 'Main-PC')

    const oldStillWorks = await app.inject({
      method: 'GET',
      url: '/api/sync-read',
      headers: { cookie: oldCookie1, 'x-account-id': userId },
    })
    assert.equal(oldStillWorks.statusCode, 401)

    const otherStillWorks = await app.inject({
      method: 'GET',
      url: '/api/sync-read',
      headers: { cookie: cookie2, 'x-account-id': userId },
    })
    assert.equal(otherStillWorks.statusCode, 401)

    const rotatedWorks = await app.inject({
      method: 'GET',
      url: '/api/sync-read',
      headers: { cookie: rotatedCookie, 'x-account-id': userId },
    })
    assert.equal(rotatedWorks.statusCode, 200)

    const oldPwdLogin = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'carol_03', password: 'OldPassword!2026', device: 'New-Device' },
    })
    assert.equal(oldPwdLogin.statusCode, 401)

    const newPwdLogin = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'carol_03', password: 'NewPassword!2026', device: 'New-Device' },
    })
    assert.equal(newPwdLogin.statusCode, 200)
  } finally {
    await close()
  }
})

test('过期会话失效与输入类型边界防御', async () => {
  const { app, db, close } = createHarness(false)
  try {
    const badInputs: unknown[] = [
      ['array-body'],
      { username: 123, password: 'ValidPassword!1', displayName: 'A', device: 'D' },
      { username: 'ab', password: 'ValidPassword!1', displayName: 'A', device: 'D' },
      { username: 'bad name', password: 'ValidPassword!1', displayName: 'A', device: 'D' },
      { username: 'valid_user', password: 'short9999', displayName: 'A', device: 'D' },
      { username: 'valid_user', password: 'a'.repeat(129), displayName: 'A', device: 'D' },
      { username: 'valid_user', password: 'ValidPassword!1', displayName: '   ', device: 'D' },
      { username: 'valid_user', password: 'ValidPassword!1', displayName: 'bad\nname', device: 'D' },
      { username: 'valid_user', password: 'ValidPassword!1', displayName: '正常名', device: 'd'.repeat(41) },
    ]
    for (const payload of badInputs) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/register',
        remoteAddress: '10.0.0.1',
        payload: payload as Record<string, unknown>,
      })
      assert.equal(res.statusCode, 400)
      assert.ok(res.json<ErrPayload>().message.length > 0)
    }

    const reg = await app.inject({
      method: 'POST',
      url: '/api/register',
      remoteAddress: '10.0.0.2',
      payload: { username: 'dave_exp', password: 'ValidPassword!1', displayName: '戴夫', device: 'Watch' },
    })
    assert.equal(reg.statusCode, 200)
    const cookie = cookiePair(getSetCookie(reg.headers))
    const userId = reg.json<AuthPayload>().user!.id
    const devId = reg.json<AuthPayload>().devices[0].id

    db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, devId)

    const expiredSync = await app.inject({
      method: 'GET',
      url: '/api/sync-read',
      headers: { cookie, 'x-account-id': userId },
    })
    assert.equal(expiredSync.statusCode, 401)
    assert.equal(expiredSync.json<ErrPayload>().message, '请重新登录')

    const expiredMe = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })
    assert.equal(expiredMe.statusCode, 200)
    assert.deepEqual(expiredMe.json<AuthPayload>(), { user: null, devices: [] })
  } finally {
    await close()
  }
})

test('登录注册频率限制与 scrypt 并发工作量保护', async () => {
  const { app, close } = createHarness(false)
  try {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/register',
      remoteAddress: '10.1.0.1',
      payload: { username: 'erin_rate', password: 'ValidPassword!1', displayName: '艾琳', device: 'Phone' },
    })
    assert.equal(reg.statusCode, 200)

    const burst = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/api/login',
          remoteAddress: `10.2.0.${i + 1}`,
          payload: { username: `ghost_${i}`, password: 'WrongPassword!1', device: 'Bot' },
        }),
      ),
    )
    assert.ok(burst.some((r) => r.statusCode === 429))

    const afterBurst = await app.inject({
      method: 'POST',
      url: '/api/login',
      remoteAddress: '10.2.1.1',
      payload: { username: 'erin_rate', password: 'ValidPassword!1', device: 'AfterBurst' },
    })
    assert.equal(afterBurst.statusCode, 200)

    let limitedLogin = false
    for (let i = 0; i < 12; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/login',
        remoteAddress: `10.3.0.${i + 1}`,
        payload: { username: 'erin_rate', password: 'WrongPassword!1', device: 'Phone' },
      })
      if (res.statusCode === 429) {
        limitedLogin = true
        break
      }
    }
    assert.equal(limitedLogin, true)

    let limitedReg = false
    for (let i = 0; i < 12; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/register',
        remoteAddress: '10.4.0.1',
        payload: { username: `spam_${i}`, password: 'ValidPassword!1', displayName: '测试', device: 'Dev' },
      })
      if (res.statusCode === 429) {
        limitedReg = true
        break
      }
    }
    assert.equal(limitedReg, true)
  } finally {
    await close()
  }
})
