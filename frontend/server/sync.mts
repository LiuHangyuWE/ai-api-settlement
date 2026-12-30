import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Profile, Statement } from '../src/accountTypes.mts'
import { parseStatement } from '../src/statement.mts'

const MAX_BILLS = 10
const MAX_BYTES = 2 * 1024 * 1024
const PAGE_LIMIT = 25
const IMMUTABLE = ['source', 'runId', 'chainId', 'vault', 'user', 'epoch', 'device', 'imported'] as const

const SCHEMA = `CREATE TABLE IF NOT EXISTS statements (
  revision INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  payload TEXT NOT NULL,
  UNIQUE(user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_statements_user_rev ON statements(user_id, revision);`

export function registerSync(
  app: FastifyInstance,
  db: DatabaseSync,
  requireUser: (req: FastifyRequest) => Profile,
): void {
  db.exec(SCHEMA)
  const selectOne = db.prepare('SELECT payload FROM statements WHERE user_id = ? AND id = ?')
  const upsert = db.prepare('INSERT OR REPLACE INTO statements (user_id, id, payload) VALUES (?, ?, ?)')
  const selectChanges = db.prepare(
    'SELECT revision, payload FROM statements WHERE user_id = ? AND revision > ? ORDER BY revision ASC LIMIT ?',
  )

  app.post('/api/sync', { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    const user = requireUser(req)
    const body = req.body
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ message: '请求体必须为对象' })
    }
    const { since, bills } = body as Record<string, unknown>
    if (typeof since !== 'number' || !Number.isSafeInteger(since) || since < 0) {
      return reply.code(400).send({ message: 'since 必须为非负安全整数' })
    }
    if (!Array.isArray(bills) || bills.length > MAX_BILLS) {
      return reply.code(400).send({ message: `bills 必须为数组且最多 ${MAX_BILLS} 张` })
    }

    const parsed: { bill: Statement; payload: string }[] = []
    const seen = new Set<string>()
    for (const raw of bills) {
      let bill: Statement
      try { bill = parseStatement(raw) } catch (err) {
        return reply.code(400).send({ message: err instanceof Error ? err.message : '账单格式无效' })
      }
      if (seen.has(bill.id)) return reply.code(400).send({ message: `账单 ID 重复: ${bill.id}` })
      seen.add(bill.id)
      const payload = JSON.stringify(bill)
      if (Buffer.byteLength(payload, 'utf8') > MAX_BYTES) {
        return reply.code(400).send({ message: `单张账单超过 2MiB 限制: ${bill.id}` })
      }
      parsed.push({ bill, payload })
    }

    const accepted: Statement[] = []
    let conflict = ''
    if (parsed.length > 0) {
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const { bill, payload } of parsed) {
          const row = selectOne.get(user.id, bill.id) as { payload: string } | undefined
          if (!row) {
            upsert.run(user.id, bill.id, payload)
            accepted.push(bill)
          } else if (row.payload === payload) {
            accepted.push(bill)
          } else {
            const cur = JSON.parse(row.payload) as Statement
            if (IMMUTABLE.some(k => cur[k] !== bill[k])) { conflict = `账单源信息不可更改: ${bill.id}`; break }
            if (bill.updatedAt > cur.updatedAt) { upsert.run(user.id, bill.id, payload); accepted.push(bill) }
            else accepted.push(cur)
          }
        }
        db.exec(conflict ? 'ROLLBACK' : 'COMMIT')
      } catch (err) {
        try { db.exec('ROLLBACK') } catch {}
        throw err
      }
    }
    if (conflict) return reply.code(409).send({ message: conflict })

    const rows = selectChanges.iterate(user.id, since, PAGE_LIMIT + 1)
    const changes: Statement[] = []
    let bytes = 0, cursor = since, more = false
    for (const row of rows) {
      const payload = String(row.payload)
      const size = Buffer.byteLength(payload, 'utf8')
      if (changes.length >= PAGE_LIMIT || (changes.length > 0 && bytes + size > MAX_BYTES)) { more = true; break }
      changes.push(JSON.parse(payload) as Statement)
      bytes += size
      cursor = Number(row.revision)
    }
    return { accepted, changes, cursor, more }
  })
}
