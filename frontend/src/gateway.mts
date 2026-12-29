import { GatewayError, httpGateway } from '../../protocol/http.ts'
import type { Account, Confirmation, Gateway, Manifest, Receipt } from '../../protocol/v1.ts'
import { check, isUInt, metrics, validId } from './model.mts'
import type { Entry, Ledger } from './model.mts'

export const api = httpGateway('/gateway')

const errors: Record<string, string> = {
  INVALID: '字段或金额无效', BAD_TICKET: '签名或票面校验失败', NO_BUDGET: '可用额度不足',
  BUSY: '该服务商已有在途请求', CONFLICT: '请求编号或票据与原记录冲突',
  NOT_OPEN: '当前账户不接受新预留', NOT_FOUND: '未找到该请求',
  CHAIN_UNAVAILABLE: '网关无法核实链上状态', RETRY: '网关暂忙，请先查询原请求再重试',
}
export function message(error: unknown) {
  if (error instanceof GatewayError) return errors[error.code] + ' (' + error.code + ')'
  if (error instanceof TypeError || error instanceof SyntaxError || error instanceof DOMException) {
    return '无法读取网关响应，请检查代理和 3001 服务'
  }
  return error instanceof Error ? error.message : '请求失败，请重试'
}

// 确定的业务拒绝与断网、限时重试分开处理，后者需保留原编号核对。
export function failedReservation(row: Entry, error: unknown): Entry {
  const { retryAllowed: _, ...original } = row
  if (error instanceof GatewayError && ['INVALID', 'NO_BUDGET', 'BUSY', 'CONFLICT', 'NOT_OPEN'].includes(error.code)) {
    return { ...original, state: 'REJECTED', rejection: message(error) }
  }
  return { ...original, state: 'UNKNOWN' }
}

function address(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value) && BigInt(value) !== 0n
}
function equal(a: string, b: string) {
  return a.toLowerCase() === b.toLowerCase()
}
function parseJson(text: string) {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('请检查 JSON 格式')
  }
}
const maxManifestBytes = 16 * 1024
export function privateMaterial(text: string) {
  return /(?:^|["\s])(?:0x)?[\da-f]{64}(?=["\s]|$)|"(?:private[_-]?key|mnemonic|secret|seed[_-]?phrase|keys)"\s*:|BEGIN [A-Z ]*PRIVATE KEY/i.test(text)
}
export async function manifestFromFile(file: Pick<File, 'name' | 'size' | 'text'>) {
  check(!/keys?\.local|private|secret|mnemonic/i.test(file.name), '请勿选择钱包或密钥文件')
  check(/\.json$/i.test(file.name) && file.size > 0 && file.size <= maxManifestBytes, '请选择 16 KB 以内的公开 JSON 部署文件')
  let text: string
  try { text = await file.text() } catch { throw new Error('无法读取文件，请重新选择或粘贴公开 JSON') }
  return parseManifest(text)
}
export function parseManifest(text: string): Manifest {
  check(new TextEncoder().encode(text).length <= maxManifestBytes, '文件过大，请仅导入公开的 deployment.json')
  const m = parseJson(text)
  check(!privateMaterial(JSON.stringify(m)),
    '检测到密钥材料，请仅导入公开的 deployment.json')
  check(m && typeof m.runId === 'string' && validId(m.runId) && isUInt(m.chainId) && isUInt(m.startBlock),
    '请提供公开的 deployment.json，需包含运行编号、链 ID 和起始区块')
  const { runId, chainId, startBlock, user, token, vault, providerA, providerB, session } = m
  const addresses = [user, token, vault, providerA, providerB, session]
  check(addresses.every(address) && new Set(addresses.map(x => x.toLowerCase())).size === addresses.length,
    '部署地址无效或重复，请勿导入私钥文件')
  return { runId, chainId, startBlock, user, token, vault, providerA, providerB, session }
}

export async function loadAccount(gateway: Gateway, manifest: Manifest, previous?: Account) {
  const a = await gateway.account(manifest.user)
  check(a && a.runId === manifest.runId && address(a.user) && equal(a.user, manifest.user)
    && (a.phase === 'EMPTY' || (address(a.session) && equal(a.session, manifest.session))),
    '网关与部署文件的运行编号、用户或会话不一致')
  check([a.epoch, a.balance, a.blockNumber, a.settledA, a.settledB, a.registeredA, a.registeredB, a.reserved, a.deadline].every(isUInt)
    && ['EMPTY', 'ACTIVE', 'FROZEN', 'CLOSED'].includes(a.phase)
    && ['OPEN', 'PAUSED', 'UNAVAILABLE', 'FROZEN', 'CLOSING', 'CLOSED'].includes(a.gate),
    '网关账户结构不符合 v1 协议')
  check(BigInt(a.blockNumber) >= BigInt(manifest.startBlock) && (!previous ||
    (BigInt(a.blockNumber) >= BigInt(previous.blockNumber) && BigInt(a.epoch) >= BigInt(previous.epoch))),
    '网关返回了旧快照，请稍后重试')
  const { pending } = metrics(a)
  check(a.gate === 'OPEN'
    ? a.phase === 'ACTIVE' && pending != null && isUInt(a.available)
      && BigInt(a.available) === BigInt(a.balance) - BigInt(a.reserved) - pending
    : a.available === null, '网关额度与账户状态不一致')
  return a
}

export function parseConfirmation(text: string, ledger: Ledger, row: Entry): Confirmation {
  const input = parseJson(text)
  const v = input?.ticket?.voucher
  const signature = input?.ticket?.signature
  check(v && row.provider && address(v.user) && equal(v.user, ledger.account.user)
    && v.epoch === ledger.account.epoch && address(v.provider) && equal(v.provider, ledger.manifest[`provider${row.provider}`]),
    '票面账户、轮次或服务商不匹配')
  check(isUInt(input.fee) && input.fee !== '0' && BigInt(input.fee) <= BigInt(row.limit!)
    && isUInt(v.nonce) && v.nonce !== '0' && isUInt(v.cumulativeAmount) && BigInt(v.cumulativeAmount) >= BigInt(input.fee)
    && typeof signature === 'string' && /^0x[\da-f]{130}$/i.test(signature),
    '请检查费用、票号、累计额和签名格式')
  const { user, provider, epoch, nonce, cumulativeAmount } = v
  return { fee: input.fee, ticket: { voucher: { user, provider, epoch, nonce, cumulativeAmount }, signature } }
}

export type Command =
  | { type: 'reserve' | 'lookup' | 'refuse'; row: Entry }
  | { type: 'confirm'; row: Entry; data: Confirmation }
  | { type: 'prepare' }

export function upsert(calls: Entry[], row: Entry) {
  return calls.some(c => c.id === row.id) ? calls.map(c => c.id === row.id ? row : c) : [row, ...calls]
}

// 只有查询原编号得到明确的 NOT_FOUND 才允许用户重发一次，超时不等于未受理。
export function afterLookupError(row: Entry, error: unknown): Entry {
  return { ...row, retryAllowed: error instanceof GatewayError && error.code === 'NOT_FOUND'
    && row.state === 'UNKNOWN' && !!row.provider && !!row.limit }
}

export function checkReservation(s: Ledger, row: Entry) {
  check(validId(row.id), '编号只允许 1 至 64 位字母、数字、下划线和短横线')
  check(row.provider && isUInt(row.limit) && row.limit !== '0', '请填写有效的预留上限')
  check(s.account.gate === 'OPEN', '当前账户不接受新预留')
  const previous = s.calls.find(c => c.id === row.id)
  check(!previous || (previous.state === 'UNKNOWN' && previous.retryAllowed
    && previous.limit === row.limit && previous.provider === row.provider), '请先查询原请求，确认未受理后再用原参数重试')
  return { requestId: row.id, user: s.account.user, epoch: s.account.epoch, limit: row.limit,
    provider: s.manifest[`provider${row.provider}`] }
}

// 网关停机期间主钱包可能已经提款。重新连上时以原请求的回执为准。
export async function reconcileClosed(gateway: Gateway, ledger: Ledger) {
  if (ledger.account.phase !== 'CLOSED') return ledger
  const calls = await Promise.all(ledger.calls.map(async row => {
    if (!['RESERVED', 'AWAITING_SIGNATURE', 'UNKNOWN'].includes(row.state)) return row
    try {
      const result = await sendCommand(gateway, { ...ledger, calls: [row] }, { type: 'lookup', row })
      return result.calls[0]
    } catch {
      // 未查到时保留原回执，不能根据账户阶段推断已过期或已登记。
      return row
    }
  }))
  return { ...ledger, calls }
}

export async function sendCommand(gateway: Gateway, s: Ledger, cmd: Command): Promise<Ledger> {
  const { user, epoch } = s.account
  if (cmd.type === 'prepare') {
    const preparation = await gateway.prepareClose(user, epoch)
    if (preparation.status === 'READY') {
      const { list } = preparation
      check(equal(list.user, user) && list.epoch === epoch && equal(list.providerA, s.manifest.providerA)
        && equal(list.providerB, s.manifest.providerB) && isUInt(list.totalA) && isUInt(list.totalB),
        '关账清单与当前部署不匹配')
    } else {
      check(preparation.status === 'WAITING' && preparation.pendingIds.every(id => typeof id === 'string' && validId(id)),
        '关账结果格式无效')
    }
    return { ...s, preparation }
  }
  const { row } = cmd
  check(row.state !== 'REJECTED', row.rejection ?? '此预留已被拒绝，请使用新的请求编号')
  check(validId(row.id), '编号只允许 1 至 64 位字母、数字、下划线和短横线')
  let receipt: Receipt
  switch (cmd.type) {
    case 'reserve': receipt = await gateway.reserve(checkReservation(s, row)); break
    case 'lookup': receipt = await gateway.lookup(row.id); break
    case 'refuse': receipt = await gateway.refuse(row.id, { reason: 'DECLINED' }); break
    case 'confirm': receipt = await gateway.confirm(row.id, cmd.data); break
  }
  check(receipt.requestId === row.id && ['RESERVED', 'CONFIRMED', 'AWAITING_SIGNATURE', 'EXPIRED'].includes(receipt.status)
    && (receipt.status === 'CONFIRMED' ? /^0x[\da-f]{64}$/i.test(receipt.digest) : receipt.digest === null),
    '网关返回的请求编号或回执格式异常')
  const updated = { ...row, state: receipt.status, digest: receipt.digest }
  delete updated.retryAllowed
  if (cmd.type === 'confirm' && receipt.status === 'CONFIRMED') {
    const v = cmd.data.ticket.voucher
    Object.assign(updated, { fee: cmd.data.fee, nonce: v.nonce, cumulative: v.cumulativeAmount })
  }
  return { ...s, calls: upsert(s.calls, updated) }
}
