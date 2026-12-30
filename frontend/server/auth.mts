import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Device, Profile } from '../src/accountTypes.mts'

const COOKIE = 'av_session', TTL_SEC = 7 * 24 * 60 * 60, TTL_MS = TTL_SEC * 1000
const SCRYPT = { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 } as const
const KEYLEN = 64, MAX_SCRYPT = 2
const DUMMY_HASH = `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${'00'.repeat(16)}$${'00'.repeat(KEYLEN)}`
const USER_RE = /^[a-z0-9_-]{3,32}$/, CTRL_RE = /[\u0000-\u001F\u007F-\u009F]/
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/, HAS_COOKIE_RE = /(?:^|;\s*)av_session=/

function fail(statusCode: number, message: string): never { throw Object.assign(new Error(message), { statusCode }) }
const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : fail(400, '请求格式错误')
const parseUsername = (v: unknown): string => {
  if (typeof v !== 'string') fail(400, '用户名格式错误')
  const name = v.trim().toLowerCase()
  return USER_RE.test(name) ? name : fail(400, '用户名需为 3 到 32 位字母、数字、_ 或 -')
}
const parseText = (v: unknown, max: number, label: string): string => {
  if (typeof v !== 'string') fail(400, `${label}格式错误`)
  const text = v.trim()
  return text.length >= 1 && text.length <= max && !CTRL_RE.test(text) ? text : fail(400, `${label}需为 1 到 ${max} 位非控制字符`)
}
const parsePassword = (v: unknown, min: number, msg: string): string =>
  typeof v === 'string' && v.length >= min && v.length <= 128 ? v : fail(400, msg)
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
const readToken = (header: string | undefined): string | null => {
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq >= 0 && part.slice(0, eq).trim() === COOKIE) {
      const val = part.slice(eq + 1).trim()
      return TOKEN_RE.test(val) ? val : null
    }
  }
  return null
}
const isUniqueErr = (err: unknown): boolean =>
  err instanceof Error && (err.message.includes('UNIQUE') || (err as { errcode?: number }).errcode === 2067)
const toProfile = (r: Record<string, unknown>): Profile => ({
  id: String(r.id), username: String(r.username), displayName: String(r.display_name), createdAt: Number(r.created_at),
})

export function registerAuth(app: FastifyInstance, db: DatabaseSync, secure: boolean): { requireUser: (req: FastifyRequest) => Profile } {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE, device_name TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
  `)

  const qUserByName = db.prepare('SELECT id, username, display_name, password_hash, created_at FROM users WHERE username = ?')
  const qUserById = db.prepare('SELECT id, username, display_name, password_hash, created_at FROM users WHERE id = ?')
  const qSessionByHash = db.prepare(
    'SELECT s.id AS sid, s.device_name, s.expires_at, u.id, u.username, u.display_name, u.created_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?',
  )
  const qDevices = db.prepare('SELECT id, device_name, created_at, expires_at FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC, id ASC')
  const iUser = db.prepare('INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
  const iSession = db.prepare('INSERT INTO sessions (id, user_id, token_hash, device_name, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
  const dExpired = db.prepare('DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?')

  let activeScrypt = 0
  const hits = new Map<string, { count: number; resetAt: number }>()
  const cookieAttrs = `; HttpOnly; SameSite=Strict; Path=/api${secure ? '; Secure' : ''}`

  const replyAuth = (reply: FastifyReply, user: Profile | null, devices: Device[], token?: string | null) => {
    if (token === null) reply.header('set-cookie', `${COOKIE}=; Max-Age=0${cookieAttrs}`)
    else if (token) reply.header('set-cookie', `${COOKIE}=${token}; Max-Age=${TTL_SEC}${cookieAttrs}`)
    reply.header('cache-control', 'no-store')
    return { user, devices }
  }
  const checkRate = (key: string, limit: number, windowMs: number) => {
    const now = Date.now()
    if (hits.size > 4096) {
      for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k)
      if (hits.size > 4096) fail(429, '服务繁忙，请稍后再试')
    }
    const entry = hits.get(key)
    if (!entry || entry.resetAt <= now) return void hits.set(key, { count: 1, resetAt: now + windowMs })
    if (entry.count >= limit) fail(429, '操作过于频繁，请稍后再试')
    entry.count++
  }
  const runScrypt = async (password: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> => {
    if (activeScrypt >= MAX_SCRYPT) fail(429, '系统繁忙，请稍后重试')
    activeScrypt++
    try {
      return await new Promise<Buffer>((resolve, reject) =>
        scrypt(password, salt, KEYLEN, { N, r, p, maxmem: SCRYPT.maxmem }, (err, key) => (err ? reject(err) : resolve(key))),
      )
    } finally { activeScrypt-- }
  }
  const hashPassword = async (password: string): Promise<string> => {
    const salt = randomBytes(16), key = await runScrypt(password, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p)
    return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${key.toString('hex')}`
  }
  const verifyPassword = async (password: string, encoded: string): Promise<boolean> => {
    const parts = encoded.split('$')
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false
    const [N, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])]
    if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N !== SCRYPT.N || r !== SCRYPT.r || p !== SCRYPT.p) return false
    const salt = Buffer.from(parts[4], 'hex'), stored = Buffer.from(parts[5], 'hex')
    if (salt.length < 16 || stored.length !== KEYLEN) return false
    const derived = await runScrypt(password, salt, N, r, p)
    return derived.length === stored.length && timingSafeEqual(derived, stored)
  }
  const inTx = <T,>(fn: () => T): T => {
    db.exec('BEGIN')
    try { const out = fn(); db.exec('COMMIT'); return out } catch (err) { db.exec('ROLLBACK'); throw err }
  }
  const listDevices = (userId: string, currentId: string, now: number): Device[] =>
    qDevices.all(userId, now).map((r) => ({
      id: String(r.id), name: String(r.device_name), createdAt: Number(r.created_at),
      expiresAt: Number(r.expires_at), current: String(r.id) === currentId,
    }))
  const createSession = (userId: string, deviceName: string, now: number) => {
    const id = randomUUID(), token = randomBytes(32).toString('base64url')
    iSession.run(id, userId, sha256(token), deviceName, now, now + TTL_MS)
    return { id, token }
  }
  const readSession = (req: FastifyRequest) => {
    const token = readToken(req.headers.cookie)
    const row = token ? qSessionByHash.get(sha256(token)) : undefined
    if (!row) return null
    const sid = String(row.sid)
    if (Number(row.expires_at) <= Date.now()) { db.prepare('DELETE FROM sessions WHERE id = ?').run(sid); return null }
    return { user: toProfile(row), session: { id: sid, name: String(row.device_name) } }
  }
  const requireSession = (req: FastifyRequest) => {
    const ctx = readSession(req)
    if (!ctx) fail(401, '请重新登录')
    const accountId = req.headers['x-account-id']
    if (typeof accountId !== 'string' || !accountId) fail(400, '缺少账号标识')
    if (accountId !== ctx.user.id) fail(409, '账号已切换，请刷新页面')
    return ctx
  }

  app.get('/api/me', (req, reply) => {
    const ctx = readSession(req)
    if (!ctx) return replyAuth(reply, null, [], req.headers.cookie && HAS_COOKIE_RE.test(req.headers.cookie) ? null : undefined)
    const now = Date.now()
    dExpired.run(ctx.user.id, now)
    return replyAuth(reply, ctx.user, listDevices(ctx.user.id, ctx.session.id, now))
  })
  app.post('/api/register', async (req, reply) => {
    checkRate(`reg:${req.ip}`, 10, 10 * 60_000)
    const body = asRecord(req.body)
    const username = parseUsername(body.username), password = parsePassword(body.password, 10, '密码需为 10 到 128 位')
    const displayName = parseText(body.displayName, 32, '显示名'), device = parseText(body.device, 40, '设备名')
    if (qUserByName.get(username)) fail(409, '用户名已被占用')
    const passwordHash = await hashPassword(password), now = Date.now()
    const user: Profile = { id: randomUUID(), username, displayName, createdAt: now }
    let created: { id: string; token: string }
    try {
      created = inTx(() => { iUser.run(user.id, user.username, user.displayName, passwordHash, user.createdAt); return createSession(user.id, device, now) })
    } catch (err) {
      if (isUniqueErr(err)) fail(409, '用户名已被占用')
      throw err
    }
    return replyAuth(reply, user, listDevices(user.id, created.id, now), created.token)
  })
  app.post('/api/login', async (req, reply) => {
    checkRate(`log:${req.ip}`, 20, 5 * 60_000)
    const body = asRecord(req.body)
    const username = parseUsername(body.username), password = parsePassword(body.password, 1, '密码格式错误')
    const device = parseText(body.device, 40, '设备名')
    checkRate(`logu:${username}`, 10, 5 * 60_000)
    const row = qUserByName.get(username)
    const ok = await verifyPassword(password, row ? String(row.password_hash) : DUMMY_HASH)
    if (!row || !ok) fail(401, '用户名或密码错误')
    // 校验密码期间可能发生密码变更，创建会话前重新核实。
    const current = qUserByName.get(username)
    if (!current || current.password_hash !== row.password_hash) fail(401, '请使用当前密码重新登录')
    const user = toProfile(current), now = Date.now()
    const created = inTx(() => { dExpired.run(user.id, now); return createSession(user.id, device, now) })
    return replyAuth(reply, user, listDevices(user.id, created.id, now), created.token)
  })
  app.post('/api/profile', (req, reply) => {
    const { user, session } = requireSession(req)
    const displayName = parseText(asRecord(req.body).displayName, 32, '显示名')
    db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(displayName, user.id)
    return replyAuth(reply, { ...user, displayName }, listDevices(user.id, session.id, Date.now()))
  })
  app.post('/api/password', async (req, reply) => {
    const { user, session } = requireSession(req)
    checkRate(`pwd:${user.id}`, 10, 10 * 60_000)
    const body = asRecord(req.body)
    const oldPassword = parsePassword(body.oldPassword, 1, '密码格式错误')
    const newPassword = parsePassword(body.password, 10, '密码需为 10 到 128 位')
    const row = qUserById.get(user.id)
    if (!row) fail(401, '请重新登录')
    const prevHash = String(row.password_hash)
    if (!(await verifyPassword(oldPassword, prevHash))) fail(401, '旧密码错误')
    const nextHash = await hashPassword(newPassword), now = Date.now()
    const rotated = inTx(() => {
      if (!db.prepare('SELECT 1 FROM sessions WHERE id = ? AND user_id = ? AND expires_at > ?').get(session.id, user.id, now)) fail(401, '请重新登录')
      const latest = qUserById.get(user.id)
      if (!latest) fail(401, '请重新登录')
      if (String(latest.password_hash) !== prevHash) fail(409, '密码已变更，请重试')
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(nextHash, user.id)
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id)
      return { user: toProfile(latest), ...createSession(user.id, session.name, now) }
    })
    return replyAuth(reply, rotated.user, listDevices(user.id, rotated.id, now), rotated.token)
  })
  app.post('/api/revoke', (req, reply) => {
    const { user, session } = requireSession(req)
    const targetId = parseText(asRecord(req.body).id, 64, '设备标识')
    if (targetId === session.id) fail(400, '不能撤销当前设备，请使用退出登录')
    if (Number(db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').run(targetId, user.id).changes) === 0) fail(404, '设备不存在')
    return replyAuth(reply, user, listDevices(user.id, session.id, Date.now()))
  })
  app.post('/api/logout', (req, reply) => {
    const { session } = requireSession(req)
    if (req.body !== undefined && req.body !== null) asRecord(req.body)
    db.prepare('DELETE FROM sessions WHERE id = ?').run(session.id)
    return replyAuth(reply, null, [], null)
  })

  return { requireUser: (req: FastifyRequest): Profile => requireSession(req).user }
}
