import { Interface } from 'ethers'
import type { Snapshot, Manifest, Phase } from '../../protocol/v1.ts'
import { check, isUInt, validId } from './model.mts'

export type WalletProvider = { request(args: { method: string; params?: unknown[] }): Promise<unknown> }
export type WalletAction = 'approve' | 'open' | 'freeze' | 'withdraw'

const CHAIN_ID = 31337n
const PHASES: readonly Phase[] = ['EMPTY', 'ACTIVE', 'FROZEN', 'CLOSED']
const ACTIONS = new Set<WalletAction>(['approve', 'open', 'freeze', 'withdraw'])

const tokenAbi = new Interface([
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 value) returns (bool)',
])

const vaultAbi = new Interface([
  'function open(uint256 amount, address session)',
  'function freeze()',
  'function withdraw()',
  'function getAccountSnapshot(address) view returns (tuple(uint256 blockNumber, uint256 epoch, address session, ' +
  'uint8 phase, uint256 deadline, uint256 balance, uint256 settledA, uint256 settledB))',
])

function isHexAddress(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value)
}

function isAddress(value: unknown): value is string {
  return isHexAddress(value) && BigInt(value) !== 0n
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value)
}

function equal(a: string, b: string) {
  return a.toLowerCase() === b.toLowerCase()
}

function parseHexQuantity(value: unknown, message: string) {
  check(typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value), message)
  return BigInt(value)
}

function hasErrorCode(error: unknown, target: number | string, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 4) return false
  const record = error as Record<string, unknown>
  if (record.code === target || (typeof target === 'number' && record.code === String(target))) return true
  for (const key of ['cause', 'error', 'info', 'data', 'originalError']) {
    if (hasErrorCode(record[key], target, depth + 1)) return true
  }
  return false
}

async function rpc(provider: WalletProvider, method: string, params: unknown[], fallback: string) {
  check(provider && typeof provider.request === 'function', '未检测到可用的浏览器钱包')
  try {
    return await provider.request(params.length ? { method, params } : { method })
  } catch (error) {
    if (hasErrorCode(error, 4001) || hasErrorCode(error, 'ACTION_REJECTED')) {
      throw new Error('用户已取消钱包操作')
    }
    if (hasErrorCode(error, -32002)) {
      throw new Error('钱包已有待确认请求，请先在钱包窗口中处理')
    }
    if (hasErrorCode(error, 4200) || hasErrorCode(error, -32601)) {
      throw new Error('当前钱包不支持所需接口')
    }
    throw new Error(fallback)
  }
}

function validateContext(m: Manifest) {
  check(validId(m.runId) && !['fixture-v1', 'demo-local'].includes(m.runId.toLowerCase()), '仅支持真实部署，演示和样例模式不能使用钱包操作')
  check(m.chainId === '31337', '仅支持本机 Hardhat 31337 测试链')
  check(isUInt(m.startBlock), '部署起始区块无效')
  const addresses = [m.user, m.token, m.vault, m.providerA, m.providerB, m.session]
  check(addresses.every(isAddress) && new Set(addresses.map(a => a.toLowerCase())).size === addresses.length, '部署地址无效')
}

function parseDeposit(deposit: string | undefined) {
  check(isUInt(deposit) && deposit !== '0', '请输入大于零的最小单位整数金额')
  const value = BigInt(deposit)
  check(value !== (1n << 256n) - 1n, '禁止无限授权，请按本次入金金额精准授权')
  return value
}

async function requireChain(provider: WalletProvider) {
  const raw = await rpc(provider, 'eth_chainId', [], '无法读取钱包当前网络')
  const id = parseHexQuantity(raw, '无法识别钱包当前网络')
  check(id === CHAIN_ID, '请先在钱包中手动切换到本机 31337 测试链')
}

async function requireAccount(provider: WalletProvider, user: string, connect: boolean) {
  const method = connect ? 'eth_requestAccounts' : 'eth_accounts'
  const raw = await rpc(provider, method, [], connect ? '无法连接浏览器钱包' : '无法读取钱包账户')
  check(Array.isArray(raw) && raw.length > 0, '尚未连接浏览器钱包账户')
  const selected = raw[0]
  check(isAddress(selected), '钱包返回的账户地址无效')
  check(equal(selected, user), '钱包选中的账户与部署用户不一致')
  return selected
}

async function requireContracts(provider: WalletProvider, m: Manifest) {
  for (const [address, label] of [[m.token, '代币'], [m.vault, '金库']] as const) {
    const code = await rpc(provider, 'eth_getCode', [address.toLowerCase(), 'latest'], `无法核对${label}合约代码`)
    check(typeof code === 'string' && /^0x[0-9a-f]{2,}$/i.test(code) && BigInt(code) !== 0n,
      `当前网络未检测到对应的${label}合约`)
  }
}

async function readTimestamp(provider: WalletProvider, m: Manifest) {
  const block = await rpc(provider, 'eth_getBlockByNumber', ['latest', false], '无法读取最新链上区块')
  check(block && typeof block === 'object', '无法读取最新链上区块')
  const { number, timestamp } = block as { number?: unknown; timestamp?: unknown }
  if (number !== undefined) {
    check(parseHexQuantity(number, '最新区块高度格式无效') >= BigInt(m.startBlock),
      '当前链区块高度低于部署起始区块')
  }
  const seconds = parseHexQuantity(timestamp, '最新区块时间格式无效')
  check(seconds > 0n && seconds <= BigInt(Number.MAX_SAFE_INTEGER), '最新区块时间超出有效范围')
  return Number(seconds)
}

async function ethCall(provider: WalletProvider, to: string, data: string, fallback: string) {
  const raw = await rpc(provider, 'eth_call', [{ to: to.toLowerCase(), data }, 'latest'], fallback)
  check(typeof raw === 'string' && /^0x[0-9a-f]+$/i.test(raw) && raw.length >= 66, fallback)
  return raw
}

async function readTokenUint(
  provider: WalletProvider,
  token: string,
  fn: 'balanceOf' | 'allowance',
  args: string[],
  fallback: string,
) {
  const data = tokenAbi.encodeFunctionData(fn, args.map(item => item.toLowerCase()))
  const raw = await ethCall(provider, token, data, fallback)
  try {
    const [value] = tokenAbi.decodeFunctionResult(fn, raw)
    check(typeof value === 'bigint' && value >= 0n, fallback)
    return value
  } catch {
    throw new Error(fallback)
  }
}

// 不依赖网关推算链上余额。掉线时仍可按合约快照冻结和提款。
async function readSnapshot(provider: WalletProvider, m: Manifest, previous?: Snapshot): Promise<Snapshot> {
  const input = vaultAbi.encodeFunctionData('getAccountSnapshot', [m.user.toLowerCase()])
  const raw = await ethCall(provider, m.vault, input, '无法读取链上金库快照')
  let s: Snapshot
  try {
    const [r] = vaultAbi.decodeFunctionResult('getAccountSnapshot', raw)
    s = { user: m.user, blockNumber: String(r.blockNumber), phase: PHASES[Number(r.phase)], epoch: String(r.epoch),
      session: r.session, deadline: String(r.deadline), balance: String(r.balance),
      settledA: String(r.settledA), settledB: String(r.settledB) }
  } catch { throw new Error('无法解析链上金库快照') }
  check(s.phase && BigInt(s.blockNumber) >= BigInt(m.startBlock), '链上金库快照无效')
  check(s.phase === 'EMPTY' ? BigInt(s.session) === 0n && s.epoch === '0'
    : equal(s.session, m.session) && s.epoch !== '0', '链上会话与部署不一致')
  if (previous) {
    check(equal(previous.user, m.user) && (!('runId' in previous) || previous.runId === m.runId)
      && BigInt(s.blockNumber) >= BigInt(previous.blockNumber) && equal(s.session, previous.session)
      && s.phase === previous.phase && s.epoch === previous.epoch && s.deadline === previous.deadline
      && s.balance === previous.balance && s.settledA === previous.settledA && s.settledB === previous.settledB,
      '链上金库状态与当前页面不一致，请先刷新后再操作')
  }
  return s
}

export async function inspectWallet(provider: WalletProvider, m: Manifest, previous?: Snapshot, connect = false) {
  validateContext(m)
  await requireChain(provider)
  const address = await requireAccount(provider, m.user, connect)
  await requireContracts(provider, m)
  const [snapshot, balance, allowance, timestamp] = await Promise.all([
    readSnapshot(provider, m, previous),
    readTokenUint(provider, m.token, 'balanceOf', [m.user], '无法读取钱包代币余额'),
    readTokenUint(provider, m.token, 'allowance', [m.user, m.vault], '无法读取代币授权额度'),
    readTimestamp(provider, m),
  ])
  return { address, snapshot, balance: String(balance), allowance: String(allowance), timestamp }
}

export async function sendWalletAction(
  provider: WalletProvider,
  m: Manifest,
  account: Snapshot,
  action: WalletAction,
  deposit?: string,
): Promise<string> {
  check(ACTIONS.has(action), '不支持的钱包操作')
  const funding = action === 'approve' || action === 'open'
  const value = funding ? parseDeposit(deposit) : 0n
  const { address, snapshot, balance, allowance, timestamp } = await inspectWallet(provider, m, account)

  let to = m.vault
  let data: string
  if (funding) {
    check(snapshot.phase === 'EMPTY' || snapshot.phase === 'CLOSED', '仅未开通或已清退的金库可以入金')
    check(BigInt(balance) >= value, '钱包代币余额不足')
    if (action === 'approve') {
      to = m.token
      data = tokenAbi.encodeFunctionData('approve', [m.vault.toLowerCase(), value])
    } else {
      check(BigInt(allowance) >= value, '代币授权额度不足，请先授权本次入金金额')
      data = vaultAbi.encodeFunctionData('open', [value, m.session.toLowerCase()])
    }
  } else if (action === 'freeze') {
    check(snapshot.phase === 'ACTIVE', '仅活跃状态的金库可以冻结')
    data = vaultAbi.encodeFunctionData('freeze', [])
  } else {
    check(snapshot.phase === 'FROZEN' && BigInt(snapshot.deadline) > 0n, '仅已冻结的金库可以提取余款')
    check(BigInt(timestamp) >= BigInt(snapshot.deadline), '挑战窗口尚未到期，暂不能提取余款')
    data = vaultAbi.encodeFunctionData('withdraw', [])
  }
  await requireChain(provider)
  await requireAccount(provider, m.user, false)
  const hash = await rpc(provider, 'eth_sendTransaction', [{ from: address, to, data, chainId: '0x7a69' }], '发送链上交易失败')
  check(isHash(hash), '钱包未返回有效的交易哈希')
  return hash
}

export async function walletReceipt(
  provider: WalletProvider,
  hash: string,
): Promise<'pending' | 'success' | 'failed'> {
  check(isHash(hash), '交易哈希格式无效')
  await requireChain(provider)
  const raw = await rpc(provider, 'eth_getTransactionReceipt', [hash], '无法查询交易回执')
  if (raw == null) return 'pending'
  check(typeof raw === 'object', '交易回执格式无效')
  const receipt = raw as { blockNumber?: unknown; status?: unknown; transactionHash?: unknown }
  if (receipt.blockNumber == null) return 'pending'
  if (receipt.transactionHash !== undefined) {
    check(isHash(receipt.transactionHash) && equal(receipt.transactionHash, hash), '交易回执与交易哈希不匹配')
  }
  const { status } = receipt
  if (status === true || status === 1 || status === '1') return 'success'
  if (status === false || status === 0 || status === '0') return 'failed'
  if (typeof status === 'string' && /^0x[0-9a-f]+$/i.test(status)) {
    const code = BigInt(status)
    if (code === 1n) return 'success'
    if (code === 0n) return 'failed'
  }
  throw new Error('交易回执状态无效')
}
