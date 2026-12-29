import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'
import { registerAuth } from './auth.mts'
import { registerSync } from './sync.mts'

// 开发服务器和独立站点使用同一套账户接口。数据库始终在前端静态目录外。
export const accountFile = () => process.env.APIVAULT_ACCOUNT_DB || resolve(import.meta.dirname, '../../.apivault/accounts.sqlite')

export function accountServer(filename = accountFile(), origin?: string) {
  if (origin && (!origin.startsWith('https://') || new URL(origin).origin !== origin))
    throw new Error('APIVAULT_ORIGIN 应为完整 HTTPS 源，不能包含路径或结尾斜杠')
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(filename)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;')
  const app = Fastify({ bodyLimit: 16 * 1024, requestTimeout: 15000 })
  app.addHook('onClose', async () => db.close())
  app.setErrorHandler((error, _, reply) => {
    const code = (error as {statusCode?:number}).statusCode ?? 500
    if (code >= 400 && code < 500) {
      const msg = error instanceof Error && !('code' in error) ? error.message : '请求格式或大小不符合要求'
      return reply.code(code).send({ message: msg })
    }
    return reply.code(500).send({ message: '账户服务暂时无法处理请求' })
  })
  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff')
    if (!req.url.startsWith('/api/')) return
    reply.header('Cache-Control', 'no-store')
    const { host, origin: from } = req.headers
    const local = host && /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/.test(host)
    const expected = origin || (local ? 'http://' + host : '')
    if (!expected || req.headers['x-apivault'] !== '1' ||
      (from !== undefined && from !== expected) || (req.method !== 'GET' && from !== expected) ||
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
      return reply.code(403).send({ message: '请从同一站点访问账户服务' })
    }
    if (req.method === 'POST' && !/^application\/json(;|$)/i.test(req.headers['content-type'] || ''))
      return reply.code(415).send({ message: '需要 JSON 请求' })
  })
  const { requireUser } = registerAuth(app, db, !!origin)
  registerSync(app, db, requireUser)
  return app
}
