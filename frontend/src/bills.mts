import type { Cloud, Statement } from './accountTypes.mts'
import { localDate, validDate } from './records.mts'
import { dateTime, isPending, isUInt, merchants } from './model.mts'
import type { Entry, Merchant, Transfer } from './model.mts'

export { localDate, validDate }

export type BillFilters = {
  source: '' | Statement['source']
  query: string
}

export type CallFilters = {
  provider: '' | Merchant
  from: string
  to: string
}

export type CallsSummary = {
  total: number
  confirmedCount: number
  feeCount: number
  missingFeeCount: number
  feeTotal: bigint | null
}

export type TransferSummary = {
  count: number
  total: bigint | null
  byProvider: Record<Merchant, bigint | null>
}

export type ProviderSummary = {
  provider: Merchant
  registered: bigint | null
  settled: bigint | null
  unpaid: bigint | null
  callCount: number
  feeCount: number
  callFee: bigint | null
  transferTotal: bigint | null
}

export type BillSummary = {
  registeredTotal: bigint | null
  settledTotal: bigint | null
  unpaidTotal: bigint | null
  refund: bigint | null
  calls: CallsSummary
  transfers: TransferSummary
  providers: ProviderSummary[]
}

export type SyncBanner = {
  badge: string
  title: string
  detail: string
  canSync: boolean
  warn: boolean
}

export const sourceLabels: Record<Statement['source'], string> = {
  demo: '演示',
  fixture: '样例网关',
  gateway: '本机网关',
}

const phaseLabels: Record<NonNullable<Statement['phase']>, string> = {
  ACTIVE: '进行中',
  FROZEN: '已冻结',
  CLOSED: '已清退',
  EMPTY: '未开通',
}

export function phaseLabel(phase: Statement['phase']): string {
  return phase ? phaseLabels[phase] : '状态未知'
}

export function emptyBillFilters(): BillFilters {
  return { source: '', query: '' }
}

export function emptyCallFilters(): CallFilters {
  return { provider: '', from: '', to: '' }
}

export function parseUInt(value?: string | null): bigint | null {
  return isUInt(value) ? BigInt(value) : null
}

function addPair(a: bigint | null, b: bigint | null): bigint | null {
  return a !== null && b !== null ? a + b : null
}

function toBigIntValue(value?: bigint | string | null): bigint | null {
  if (typeof value === 'bigint') return value >= 0n ? value : null
  return parseUInt(value)
}

export function formatToken(value?: bigint | string | null): string {
  const n = toBigIntValue(value)
  if (n === null) return '—'
  const whole = (n / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${whole}.${String(n % 100n).padStart(2, '0')}`
}

export function exactToken(value?: bigint | string | null): string {
  const n = toBigIntValue(value)
  if (n === null) return '—'
  return `${n / 100n}.${String(n % 100n).padStart(2, '0')}`
}

export function callStatus(row: Entry, bill: Pick<Statement, 'phase' | 'settledA' | 'settledB'>): string {
  if (row.state === 'CONFIRMED') {
    const cumulative = parseUInt(row.cumulative)
    if (row.provider && cumulative !== null) {
      const settled = parseUInt(row.provider === 'A' ? bill.settledA : bill.settledB)
      if (settled !== null) {
        if (cumulative <= settled) return '已结算'
        return bill.phase === 'CLOSED' ? '已过期' : '待结算'
      }
    }
    return '已登记'
  }
  if (bill.phase === 'CLOSED' && isPending(row)) return '待核对'
  return {
    VERIFYING: '待核对',
    AWAITING_SIGNATURE: '待补签',
    RESERVED: '已预留',
    EXPIRED: '已过期',
    UNKNOWN: '待查询',
    REJECTED: '预留失败',
  }[row.state]
}

export function sortBills(bills: readonly Statement[]): Statement[] {
  return [...bills].sort((a, b) => {
    const timeA = Number.isFinite(a.updatedAt) ? a.updatedAt : -Infinity
    const timeB = Number.isFinite(b.updatedAt) ? b.updatedAt : -Infinity
    if (timeB !== timeA) return timeB - timeA
    return b.id.localeCompare(a.id)
  })
}

export function filterBills(bills: readonly Statement[], filters: BillFilters): Statement[] {
  const keyword = filters.query.trim().toLowerCase()
  return sortBills(bills).filter(bill => {
    if (filters.source && bill.source !== filters.source) return false
    if (!keyword) return true
    return [bill.runId, bill.device, bill.id, bill.epoch, bill.vault, bill.user]
      .some(field => field.toLowerCase().includes(keyword))
  })
}

export function filterBillCalls(calls: readonly Entry[], filters: CallFilters): Entry[] {
  const from = validDate(filters.from) ? filters.from : ''
  const to = validDate(filters.to) ? filters.to : ''
  return calls.filter(row => {
    if (filters.provider && row.provider !== filters.provider) return false
    if (from || to) {
      const day = localDate(row.at)
      if (!day) return false
      if (from && day < from) return false
      if (to && day > to) return false
    }
    return true
  })
}

export function paginate<T>(items: readonly T[], page: number, pageSize: number) {
  const size = Math.max(1, Math.floor(pageSize))
  const pages = Math.max(1, Math.ceil(items.length / size))
  const current = Math.max(0, Math.min(Math.floor(page), pages - 1))
  return {
    page: current,
    pages,
    total: items.length,
    items: items.slice(current * size, (current + 1) * size),
  }
}

export function summarizeCalls(calls: readonly Entry[]): CallsSummary {
  let sum = 0n
  let confirmedCount = 0
  let feeCount = 0
  let missingFeeCount = 0
  for (const row of calls) {
    if (row.state !== 'CONFIRMED') continue
    confirmedCount++
    const fee = parseUInt(row.fee)
    if (fee !== null) {
      sum += fee
      feeCount++
    } else {
      missingFeeCount++
    }
  }
  return {
    total: calls.length,
    confirmedCount,
    feeCount,
    missingFeeCount,
    feeTotal: feeCount > 0 ? sum : null,
  }
}

function sumTransferList(list: readonly Transfer[]): bigint | null {
  if (!list.length) return null
  let sum = 0n
  for (const item of list) {
    const value = parseUInt(item.amount)
    if (value === null) return null
    sum += value
  }
  return sum
}

export function summarizeTransfers(transfers: readonly Transfer[]): TransferSummary {
  return {
    count: transfers.length,
    total: sumTransferList(transfers),
    byProvider: {
      A: sumTransferList(transfers.filter(t => t.provider === 'A')),
      B: sumTransferList(transfers.filter(t => t.provider === 'B')),
    },
  }
}

export function summarizeBill(bill: Statement): BillSummary {
  const calls = summarizeCalls(bill.calls)
  const transfers = summarizeTransfers(bill.transfers)
  const providers: ProviderSummary[] = merchants.map(provider => {
    const registered = parseUInt(provider === 'A' ? bill.registeredA : bill.registeredB)
    const settled = parseUInt(provider === 'A' ? bill.settledA : bill.settledB)
    const unpaid = registered !== null && settled !== null && registered >= settled ? registered - settled : null
    const providerCalls = summarizeCalls(bill.calls.filter(c => c.provider === provider))
    return {
      provider,
      registered,
      settled,
      unpaid,
      callCount: providerCalls.total,
      feeCount: providerCalls.feeCount,
      callFee: providerCalls.feeTotal,
      transferTotal: transfers.byProvider[provider],
    }
  })
  return {
    registeredTotal: addPair(providers[0].registered, providers[1].registered),
    settledTotal: addPair(providers[0].settled, providers[1].settled),
    unpaidTotal: addPair(providers[0].unpaid, providers[1].unpaid),
    refund: parseUInt(bill.refund),
    calls,
    transfers,
    providers,
  }
}

export function syncStatusInfo(
  cloud: Pick<Cloud, 'user' | 'loading' | 'unavailable' | 'syncing' | 'syncError' | 'error' | 'lastSync' | 'pending' | 'guestCount'>,
): SyncBanner {
  if (!cloud.user && cloud.syncError) {
    return { badge: '保存异常', title: '请先导出账单', detail: cloud.syncError, canSync: false, warn: true }
  }
  if (cloud.unavailable) {
    return {
      badge: '同步离线',
      title: '同步服务暂不可用',
      detail: cloud.syncError || '当前展示的账单可能尚未更新，稍后可在账户页查看连接状态',
      canSync: false,
      warn: true,
    }
  }
  if (cloud.loading && !cloud.user) {
    return {
      badge: '检查中',
      title: '正在核对账户状态',
      detail: '核对完成后将显示账单同步信息，本地账单可先直接查阅',
      canSync: false,
      warn: false,
    }
  }
  if (!cloud.user) {
    return {
      badge: '访客模式',
      title: '仅本机可见',
      detail: cloud.guestCount > 0
        ? `当前浏览器有 ${cloud.guestCount} 份本地账单，登录账户后可在账户页导入并跨设备同步`
        : '当前账单仅保存在此浏览器，登录账户后可跨设备同步历史快照',
      canSync: false,
      warn: false,
    }
  }
  const name = cloud.user.displayName || cloud.user.username
  const problem = cloud.syncError
  if (problem) {
    return { badge: '同步异常', title: name, detail: problem, canSync: true, warn: true }
  }
  if (cloud.syncing) {
    return { badge: '同步中', title: name, detail: '正在同步各设备的账单快照', canSync: true, warn: false }
  }
  const syncedText = cloud.lastSync ? `最近同步于 ${dateTime(cloud.lastSync, true)}` : '尚未执行账单同步'
  const detail = cloud.pending > 0
    ? `有 ${cloud.pending} 份本地变动待上传，${syncedText}`
    : cloud.guestCount > 0
      ? `${syncedText}，另有 ${cloud.guestCount} 份访客账单可在账户页导入`
      : syncedText
  return {
    badge: cloud.pending > 0 ? '待同步' : '已登录',
    title: name,
    detail,
    canSync: true,
    warn: false,
  }
}

export function csvCell(value: unknown): string {
  const raw = value == null ? '' : String(value)
  const safe = /^[\t\r\n ]*[=+\-@]|^[\t\r\n]/.test(raw) ? "'" + raw : raw
  return '"' + safe.replaceAll('"', '""') + '"'
}

export function billCsvName(bill: Statement): string {
  const clean = (s: string) => s.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'bill'
  return `apivault-${clean(bill.runId)}-epoch-${clean(bill.epoch)}.csv`
}

export function buildBillCsv(bill: Statement): string {
  const summary = summarizeBill(bill)
  const rawUnit = (value: bigint | null) => (value === null ? '—' : value.toString())
  const rows: string[][] = [
    ['账单快照摘要', '数值', '最小单位'],
    ['账单编号', bill.id, ''],
    ['来源', sourceLabels[bill.source] + (bill.imported ? ' · 访客副本' : ''), ''],
    ['运行编号', bill.runId, ''],
    ['轮次', bill.epoch, ''],
    ['记录设备', bill.device || '未知设备', ''],
    ['数据截至', dateTime(bill.updatedAt, true), ''],
    ['账户阶段', phaseLabel(bill.phase), ''],
    ['链 ID', bill.chainId, ''],
    ['用户地址', bill.user, ''],
    ['金库地址', bill.vault, ''],
    ['账户累计已登记 (Token)', exactToken(summary.registeredTotal), rawUnit(summary.registeredTotal)],
    ['服务商 A 已登记 (Token)', exactToken(summary.providers[0].registered), rawUnit(summary.providers[0].registered)],
    ['服务商 B 已登记 (Token)', exactToken(summary.providers[1].registered), rawUnit(summary.providers[1].registered)],
    ['账户累计已结算 (Token)', exactToken(summary.settledTotal), rawUnit(summary.settledTotal)],
    ['服务商 A 已结算 (Token)', exactToken(summary.providers[0].settled), rawUnit(summary.providers[0].settled)],
    ['服务商 B 已结算 (Token)', exactToken(summary.providers[1].settled), rawUnit(summary.providers[1].settled)],
    ['退款金额 (Token)', exactToken(summary.refund), rawUnit(summary.refund)],
    ['明细已确认请求金额 (Token)', exactToken(summary.calls.feeTotal), rawUnit(summary.calls.feeTotal)],
    ['明细已确认可核实笔数', String(summary.calls.feeCount), ''],
    ['账单调用记录总数', String(summary.calls.total), ''],
  ]

  if (bill.transfers.length > 0) {
    rows.push(['演示结算合计 (Token)', exactToken(summary.transfers.total), rawUnit(summary.transfers.total)])
  }

  if (bill.calls.length > 0) {
    rows.push([])
    rows.push([
      '请求编号', '记录时间', '服务商', '状态', '用量',
      '单价 (Token)', '预留上限 (Token)', '费用 (Token)', '费用 (最小单位)',
      '票号', '累计金额 (Token)',
    ])
    for (const row of bill.calls) {
      const feeUnit = parseUInt(row.fee)
      rows.push([
        row.id,
        dateTime(row.at, true),
        row.provider ? `服务商 ${row.provider}` : '—',
        callStatus(row, bill),
        row.units ?? '—',
        exactToken(row.unitPrice),
        exactToken(row.limit),
        exactToken(row.fee),
        feeUnit === null ? '—' : feeUnit.toString(),
        row.nonce ?? '—',
        exactToken(row.cumulative),
      ])
    }
  }

  if (bill.transfers.length > 0) {
    rows.push([])
    rows.push(['演示结算时间', '服务商', '金额 (Token)', '金额 (最小单位)'])
    for (const item of bill.transfers) {
      const unit = parseUInt(item.amount)
      rows.push([
        dateTime(item.at, true),
        `服务商 ${item.provider}`,
        exactToken(item.amount),
        unit === null ? '—' : unit.toString(),
      ])
    }
  }

  return '\uFEFF' + rows.map(line => line.map(csvCell).join(',')).join('\r\n')
}
