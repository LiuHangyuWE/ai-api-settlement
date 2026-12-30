import type { Statement } from './accountTypes.mts'
import type { Ledger } from './model.mts'
import type { SyncResult } from './accountApi.mts'
import { readEntries } from './browserState.mts'
import { cleanCalls, parseStatement, snapshot, sourceOf } from './statement.mts'

type Local = { bill: Statement; pending: boolean }
type Exchange = (since: number, bills: Statement[]) => Promise<SyncResult>
type Store = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem'>
export const prefix = (user?: string) => user ? 'apivault.member.' + user + '.' : 'apivault.'
const slot = (m: { chainId: string; vault: string; runId: string; user: string }, epoch: string) =>
  [m.chainId, m.vault.toLowerCase(), m.runId, m.user.toLowerCase(), epoch].join('.')

function readLocal(store: Store, key: string): Local | undefined {
  try {
    const raw = JSON.parse(store.getItem(key) || 'null')
    if (raw) return { bill: parseStatement(raw.bill), pending: raw.pending === true }
  } catch { /* 单条损坏不影响其他轮次 */ }
}

function keys(store: Store, start: string) {
  return Array.from({ length: store.length }, (_, i) => store.key(i) || '').filter(k => k.startsWith(start))
}

// 只有本设备产生的账单和用户明确导入的副本可进入上传队列。远端读取结果只在内存展示。
export class Archive {
  readonly root: string
  readonly device: string
  readonly user?: string
  private store?: Store
  private local = new Map<string, Local>()
  private remote = new Map<string, Statement>()
  private cursor = 0
  private series = 'original'
  private unsavedSeries = false
  warning = ''

  constructor(device: string, user?: string, storage?: Store) {
    this.user = user
    this.device = device
    this.root = prefix(user) + 'statements.'
    try {
      this.store = storage || localStorage
      this.read()
      if (!user) this.legacy()
    } catch { this.warning = '本机存储不可用，请在关闭页面前导出账单。' }
  }

  read() {
    if (!this.store) return
    try {
      if (!this.unsavedSeries) this.series = this.store.getItem(prefix(this.user) + 'demo.series') || 'original'
      for (const key of keys(this.store, this.root)) {
        const item = readLocal(this.store, key)
        const current = this.local.get(key)
        // 存储写满后内存中可能还有未导出或待上传的新版本。
        if (item && (!current || item.bill.updatedAt > current.bill.updatedAt ||
          (item.bill.updatedAt === current.bill.updatedAt && !item.pending))) this.local.set(key, item)
      }
    } catch { this.warning = '本机存储不可用，请在关闭页面前导出账单。' }
  }

  private write(key: string, item: Local) {
    this.local.set(key, item)
    try { this.store?.setItem(key, JSON.stringify(item)) }
    catch { this.warning = '本机未能保存账单，请及时导出或同步。' }
  }

  // 旧版 v1 只保留了分轮回执。缺少账户快照时不根据费用倒推已结水位或退款。
  private legacy() {
    const store = this.store!
    const start = 'apivault.receipts.'
    for (const key of keys(store, start)) {
      const parts = key.slice(start.length).split('.')
      if (parts.length !== 5) continue
      const [chainId, vault, runId, user, epoch] = parts
      const name = this.root + slot({ chainId, vault, runId, user }, epoch)
      if (this.local.has(name)) continue
      try {
        const calls = cleanCalls(readEntries(JSON.parse(store.getItem(key) || '[]')))
        if (!calls.length) continue
        const bill = parseStatement({ id: crypto.randomUUID(), source: sourceOf(runId), chainId, vault, runId, user, epoch,
          device: this.device, updatedAt: Date.now(), phase: null, calls, transfers: [] })
        this.write(name, { bill, pending: false })
      } catch { /* 忽略无效的历史缓存 */ }
    }
  }

  capture(ledger: Ledger, reset = false) {
    try {
      if (reset) {
        this.series = crypto.randomUUID()
        try {
          this.store?.setItem(prefix(this.user) + 'demo.series', this.series)
          this.unsavedSeries = false
        } catch {
          this.unsavedSeries = true
          this.warning = '本机未能保存新的演示进度，请及时导出账单。'
        }
      }
      const { manifest: m, account: a } = ledger
      if (a.phase === 'EMPTY' && !ledger.calls.length) return false
      const name = this.root + (m.runId === 'demo-local' ? 'demo.' + this.series + '.' + a.epoch : slot(m, a.epoch))
      const previous = this.local.get(name)?.bill
      const bill = snapshot(ledger, previous?.id ?? crypto.randomUUID(), previous?.device ?? this.device, previous?.updatedAt ?? Date.now())
      if (previous && JSON.stringify(bill) === JSON.stringify(previous)) return false
      bill.updatedAt = Math.max(Date.now(), (previous?.updatedAt || 0) + 1)
      this.write(name, { bill, pending: !!this.user })
      return true
    } catch { this.warning = '本轮账单未能归档，请先从调用记录导出。'; return false }
  }

  get bills() {
    const combined = new Map(this.remote)
    for (const { bill } of this.local.values()) {
      const other = combined.get(bill.id)
      if (!other || bill.updatedAt >= other.updatedAt) combined.set(bill.id, bill)
    }
    return [...combined.values()]
  }

  get pending() { return [...this.local.values()].filter(item => item.pending) }

  guestCopies() {
    if (!this.store || !this.user) return []
    const seen = new Map(this.bills.map(bill => [bill.id, bill.updatedAt]))
    try {
      return keys(this.store, prefix() + 'statements.').flatMap(key => {
        const bill = readLocal(this.store!, key)?.bill
        return bill && bill.updatedAt > (seen.get(bill.id) ?? 0) ? [bill] : []
      })
    } catch {
      this.warning = '本机存储不可用，暂时无法读取访客账单。'
      return []
    }
  }

  importCopies(copies: Statement[]) {
    if (!this.user) return
    for (const bill of copies) this.write(this.root + 'import.' + bill.id, {
      bill: { ...bill, imported: true }, pending: true,
    })
  }

  async sync(exchange: Exchange) {
    if (!this.user) return
    // 一次一张，避免多张大账单合并超过请求上限。只确认发送时的版本。
    const queue = [...this.local].filter(([, item]) => item.pending)
    let index = 0, more = true
    while (index < queue.length || more) {
      const entry = queue[index++]
      const reply = await exchange(this.cursor, entry ? [entry[1].bill] : [])
      if (!Number.isSafeInteger(reply.cursor) || reply.cursor < this.cursor || (reply.more && reply.cursor === this.cursor))
        throw new Error('同步进度异常，请刷新页面')
      const changes = reply.changes.map(parseStatement)
      if (entry) {
        const [key, sent] = entry
        const received = parseStatement(reply.accepted[0])
        if (received.id !== sent.bill.id || received.updatedAt < sent.bill.updatedAt) throw new Error('未能确认账单版本')
        const now = this.store && readLocal(this.store, key)
        if (now && now.bill.updatedAt > sent.bill.updatedAt) this.local.set(key, now)
        else if (this.local.get(key) === sent) this.write(key, { bill: received, pending: false })
      }
      for (const bill of changes) this.remote.set(bill.id, bill)
      this.cursor = reply.cursor
      more = reply.more
    }
  }
}
