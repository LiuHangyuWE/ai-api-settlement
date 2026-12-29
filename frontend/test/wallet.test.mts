import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Interface } from 'ethers'
import type { Account, Manifest, Phase } from '../../protocol/v1.ts'
import { sample } from '../../testing/sample.ts'
import { emptyDemo } from '../src/demo.mts'
import { inspectWallet, sendWalletAction, walletReceipt } from '../src/wallet.mts'
import type { WalletAction, WalletProvider } from '../src/wallet.mts'

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const TX_HASH = '0x' + 'ab'.repeat(32)
const OTHER_HASH = '0x' + 'cd'.repeat(32)
const PHASES: readonly Phase[] = ['EMPTY', 'ACTIVE', 'FROZEN', 'CLOSED']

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

function liveFixture(patch: Partial<Account> = {}): { manifest: Manifest; account: Account } {
  const { manifest, account } = sample()
  const liveManifest: Manifest = { ...manifest, runId: 'live-run-01' }
  const liveAccount: Account = { ...account, runId: liveManifest.runId, ...patch }
  return { manifest: liveManifest, account: liveAccount }
}

function emptyAccount(manifest: Manifest): Account {
  return {
    runId: manifest.runId,
    user: manifest.user,
    blockNumber: '2',
    epoch: '0',
    session: ZERO_ADDRESS,
    phase: 'EMPTY',
    deadline: '0',
    balance: '0',
    settledA: '0',
    settledB: '0',
    registeredA: '0',
    registeredB: '0',
    reserved: '0',
    available: null,
    gate: 'UNAVAILABLE',
  }
}

type MockOptions = {
  manifest: Manifest
  account: Account
  chainId?: string
  accounts?: string[]
  tokenCode?: string
  vaultCode?: string
  blockNumber?: bigint
  timestamp?: number
  tokenBalance?: bigint
  allowance?: bigint
  snapshot?: Partial<Account>
  txHash?: unknown
  receipt?: unknown
  errors?: Partial<Record<string, unknown>>
}

function createMockWallet(options: MockOptions) {
  const calls: Array<{ method: string; params?: unknown[] }> = []
  const { manifest } = options
  const snapSource = { ...options.account, ...options.snapshot }
  const provider: WalletProvider = {
    async request(args) {
      calls.push(args)
      if (options.errors && Object.hasOwn(options.errors, args.method)) {
        throw options.errors[args.method]
      }
      switch (args.method) {
        case 'eth_chainId':
          return options.chainId ?? '0x7a69'
        case 'eth_accounts':
        case 'eth_requestAccounts':
          return options.accounts ?? [manifest.user]
        case 'eth_getCode': {
          const target = String(args.params?.[0] ?? '').toLowerCase()
          if (target === manifest.token.toLowerCase()) return options.tokenCode ?? '0x6080'
          if (target === manifest.vault.toLowerCase()) return options.vaultCode ?? '0x6080'
          return '0x'
        }
        case 'eth_getBlockByNumber': {
          const num = options.blockNumber ?? BigInt(snapSource.blockNumber)
          const ts = options.timestamp ?? 1_700_000_000
          return { number: '0x' + num.toString(16), timestamp: '0x' + ts.toString(16) }
        }
        case 'eth_call': {
          const tx = args.params?.[0] as { to?: string; data?: string } | undefined
          const to = String(tx?.to ?? '').toLowerCase()
          const data = String(tx?.data ?? '')
          if (to === manifest.token.toLowerCase()) {
            const parsed = tokenAbi.parseTransaction({ data })
            if (parsed?.name === 'balanceOf') {
              assert.equal(String(parsed.args[0]).toLowerCase(), manifest.user.toLowerCase())
              return tokenAbi.encodeFunctionResult('balanceOf', [options.tokenBalance ?? 10000n])
            }
            if (parsed?.name === 'allowance') {
              assert.equal(String(parsed.args[0]).toLowerCase(), manifest.user.toLowerCase())
              assert.equal(String(parsed.args[1]).toLowerCase(), manifest.vault.toLowerCase())
              return tokenAbi.encodeFunctionResult('allowance', [options.allowance ?? 0n])
            }
          }
          if (to === manifest.vault.toLowerCase()) {
            const parsed = vaultAbi.parseTransaction({ data })
            if (parsed?.name === 'getAccountSnapshot') {
              assert.equal(String(parsed.args[0]).toLowerCase(), manifest.user.toLowerCase())
              return vaultAbi.encodeFunctionResult('getAccountSnapshot', [[
                BigInt(snapSource.blockNumber),
                BigInt(snapSource.epoch),
                snapSource.session,
                BigInt(PHASES.indexOf(snapSource.phase)),
                BigInt(snapSource.deadline),
                BigInt(snapSource.balance),
                BigInt(snapSource.settledA),
                BigInt(snapSource.settledB),
              ]])
            }
          }
          throw new Error('unexpected eth_call')
        }
        case 'eth_sendTransaction':
          return 'txHash' in options ? options.txHash : TX_HASH
        case 'eth_getTransactionReceipt':
          return 'receipt' in options ? options.receipt : null
        default:
          throw new Error('unexpected rpc method ' + args.method)
      }
    },
  }
  return { provider, calls }
}

test('fixture · inspectWallet 默认仅调用 eth_accounts，connect 为 true 才请求连接并返回余额授权与链时间', async () => {
  const { manifest } = liveFixture()
  const account = emptyAccount(manifest)

  const passive = createMockWallet({
    manifest,
    account,
    accounts: [manifest.user.toLowerCase()],
    tokenBalance: 10000n,
    allowance: 2500n,
    blockNumber: 5n,
    timestamp: 1_700_000_123,
    snapshot: { blockNumber: '5' },
  })
  const state = await inspectWallet(passive.provider, manifest, account)
  assert.deepEqual(state, {
    snapshot: { blockNumber: '5', epoch: '0', session: ZERO_ADDRESS, phase: 'EMPTY', balance: '0',
      settledA: '0', settledB: '0', deadline: '0', user: manifest.user },
    address: manifest.user.toLowerCase(),
    balance: '10000',
    allowance: '2500',
    timestamp: 1_700_000_123,
  })
  assert(passive.calls.some(c => c.method === 'eth_accounts'))
  assert(!passive.calls.some(c => c.method === 'eth_requestAccounts'))

  const active = createMockWallet({ manifest, account, tokenBalance: 0n, allowance: 0n, timestamp: 1_700_000_456 })
  const connected = await inspectWallet(active.provider, manifest, account, true)
  assert.deepEqual(connected, {
    snapshot: { ...state.snapshot, blockNumber: '2' },
    address: manifest.user,
    balance: '0',
    allowance: '0',
    timestamp: 1_700_000_456,
  })
  assert(active.calls.some(c => c.method === 'eth_requestAccounts'))
  assert(!active.calls.some(c => c.method === 'eth_accounts'))
})

test('fixture · sendWalletAction 精准发送 approve 与 open 单笔交易，不含 ETH 值且不等待回执', async () => {
  const { manifest } = liveFixture()
  const account = emptyAccount(manifest)

  const approveMock = createMockWallet({ manifest, account, tokenBalance: 10000n, allowance: 0n })
  const approveHash = await sendWalletAction(approveMock.provider, manifest, account, 'approve', '6000')
  assert.equal(approveHash, TX_HASH)
  const approveReq = approveMock.calls.find(c => c.method === 'eth_sendTransaction')
  assert(approveReq)
  const approveTx = approveReq.params?.[0] as Record<string, unknown>
  assert.equal(approveTx.chainId, '0x7a69')
  assert.equal(approveTx.from, manifest.user)
  assert.equal(approveTx.to, manifest.token)
  assert.equal('value' in approveTx, false)
  const parsedApprove = tokenAbi.parseTransaction({ data: String(approveTx.data) })
  assert.equal(parsedApprove?.name, 'approve')
  assert.equal(String(parsedApprove?.args[0]).toLowerCase(), manifest.vault.toLowerCase())
  assert.equal(parsedApprove?.args[1], 6000n)
  assert(!approveMock.calls.some(c => c.method === 'eth_getTransactionReceipt' || c.method === 'eth_requestAccounts'))

  const openMock = createMockWallet({
    manifest,
    account,
    tokenBalance: 10000n,
    allowance: 6000n,
    snapshot: { blockNumber: '3' },
  })
  const openHash = await sendWalletAction(openMock.provider, manifest, account, 'open', '6000')
  assert.equal(openHash, TX_HASH)
  const openTx = openMock.calls.find(c => c.method === 'eth_sendTransaction')?.params?.[0] as Record<string, unknown>
  assert.equal(openTx.from, manifest.user)
  assert.equal(openTx.to, manifest.vault)
  assert.equal('value' in openTx, false)
  const parsedOpen = vaultAbi.parseTransaction({ data: String(openTx.data) })
  assert.equal(parsedOpen?.name, 'open')
  assert.equal(parsedOpen?.args[0], 6000n)
  assert.equal(String(parsedOpen?.args[1]).toLowerCase(), manifest.session.toLowerCase())
  assert(!openMock.calls.some(c => c.method === 'eth_getTransactionReceipt'))

  const closedAccount: Account = {
    ...liveFixture({ phase: 'CLOSED', balance: '0', available: null, gate: 'CLOSED', settledA: '4500' }).account,
  }
  const reopenApprove = createMockWallet({ manifest, account: closedAccount, tokenBalance: 8000n, allowance: 0n })
  assert.equal(await sendWalletAction(reopenApprove.provider, manifest, closedAccount, 'approve', '8000'), TX_HASH)
  const reopenOpen = createMockWallet({ manifest, account: closedAccount, tokenBalance: 8000n, allowance: 8000n })
  assert.equal(await sendWalletAction(reopenOpen.provider, manifest, closedAccount, 'open', '8000'), TX_HASH)
})

test('fixture · sendWalletAction 仅在 ACTIVE 冻结且仅在链时间到期时从 FROZEN 提款', async () => {
  const { manifest, account: pausedActive } = liveFixture({ phase: 'ACTIVE', gate: 'PAUSED', available: null })
  const freezeMock = createMockWallet({ manifest, account: pausedActive })
  const freezeHash = await sendWalletAction(freezeMock.provider, manifest, pausedActive, 'freeze')
  assert.equal(freezeHash, TX_HASH)
  const freezeTx = freezeMock.calls.find(c => c.method === 'eth_sendTransaction')?.params?.[0] as Record<string, unknown>
  assert.equal(freezeTx.to, manifest.vault)
  assert.equal('value' in freezeTx, false)
  assert.equal(vaultAbi.parseTransaction({ data: String(freezeTx.data) })?.name, 'freeze')

  const deadline = 1_700_086_400
  const frozenAccount = liveFixture({
    phase: 'FROZEN',
    gate: 'FROZEN',
    available: null,
    deadline: String(deadline),
  }).account

  const notDueMock = createMockWallet({ manifest, account: frozenAccount, timestamp: deadline - 1 })
  await assert.rejects(sendWalletAction(notDueMock.provider, manifest, frozenAccount, 'withdraw'), /尚未到期/)
  assert(!notDueMock.calls.some(c => c.method === 'eth_sendTransaction'))

  const exactDueMock = createMockWallet({ manifest, account: frozenAccount, timestamp: deadline })
  const withdrawHash = await sendWalletAction(exactDueMock.provider, manifest, frozenAccount, 'withdraw')
  assert.equal(withdrawHash, TX_HASH)
  const withdrawTx = exactDueMock.calls.find(c => c.method === 'eth_sendTransaction')?.params?.[0] as Record<string, unknown>
  assert.equal(withdrawTx.to, manifest.vault)
  assert.equal('value' in withdrawTx, false)
  assert.equal(vaultAbi.parseTransaction({ data: String(withdrawTx.data) })?.name, 'withdraw')
})

test('fixture · 拒绝 fixture、demo、非 31337 网络、账户不匹配和缺失合约，绝不自动切链', async () => {
  const fixtureSample = sample()
  const fixtureMock = createMockWallet({ manifest: fixtureSample.manifest, account: fixtureSample.account })
  await assert.rejects(inspectWallet(fixtureMock.provider, fixtureSample.manifest, fixtureSample.account), /真实部署/)
  assert.equal(fixtureMock.calls.length, 0)

  const demo = emptyDemo()
  const demoMock = createMockWallet({ manifest: demo.manifest, account: demo.account })
  await assert.rejects(sendWalletAction(demoMock.provider, demo.manifest, demo.account, 'freeze'), /真实部署/)
  assert.equal(demoMock.calls.length, 0)

  const { manifest, account } = liveFixture()
  const wrongManifestChain = { ...manifest, chainId: '1' }
  const chainManifestMock = createMockWallet({ manifest: wrongManifestChain, account })
  await assert.rejects(inspectWallet(chainManifestMock.provider, wrongManifestChain, account), /31337/)
  assert.equal(chainManifestMock.calls.length, 0)

  const wrongWalletChain = createMockWallet({ manifest, account, chainId: '0x1' })
  await assert.rejects(sendWalletAction(wrongWalletChain.provider, manifest, account, 'freeze'), /31337/)
  assert(!wrongWalletChain.calls.some(c => c.method.startsWith('wallet_')))

  const emptyAccounts = createMockWallet({ manifest, account, accounts: [] })
  await assert.rejects(inspectWallet(emptyAccounts.provider, manifest, account), /尚未连接/)

  const wrongSelected = createMockWallet({ manifest, account, accounts: [manifest.providerA, manifest.user] })
  await assert.rejects(sendWalletAction(wrongSelected.provider, manifest, account, 'freeze'), /不一致/)

  const missingToken = createMockWallet({ manifest, account, tokenCode: '0x' })
  await assert.rejects(inspectWallet(missingToken.provider, manifest, account), /代币合约/)

  const missingVault = createMockWallet({ manifest, account, vaultCode: '0x' })
  await assert.rejects(sendWalletAction(missingVault.provider, manifest, account, 'freeze'), /金库合约/)
})

test('fixture · 拒绝金额非法、无限授权、余额或授权不足、阶段错误以及链上快照漂移', async () => {
  const { manifest, account: activeAccount } = liveFixture()
  const freshAccount = emptyAccount(manifest)
  const maxUint256 = String((1n << 256n) - 1n)

  for (const invalid of [undefined, '', '0', '0100', '10.00', '-10', 'abc', maxUint256]) {
    const mock = createMockWallet({ manifest, account: freshAccount, tokenBalance: (1n << 256n) - 1n })
    await assert.rejects(sendWalletAction(mock.provider, manifest, freshAccount, 'approve', invalid))
    assert.equal(mock.calls.length, 0)
  }

  const lowBalanceApprove = createMockWallet({ manifest, account: freshAccount, tokenBalance: 5000n })
  await assert.rejects(sendWalletAction(lowBalanceApprove.provider, manifest, freshAccount, 'approve', '6000'), /余额不足/)
  assert(!lowBalanceApprove.calls.some(c => c.method === 'eth_sendTransaction'))

  const lowBalanceOpen = createMockWallet({ manifest, account: freshAccount, tokenBalance: 5000n, allowance: 6000n })
  await assert.rejects(sendWalletAction(lowBalanceOpen.provider, manifest, freshAccount, 'open', '6000'), /余额不足/)

  const lowAllowanceOpen = createMockWallet({ manifest, account: freshAccount, tokenBalance: 10000n, allowance: 5999n })
  await assert.rejects(sendWalletAction(lowAllowanceOpen.provider, manifest, freshAccount, 'open', '6000'), /授权额度不足/)

  const activeMock = createMockWallet({ manifest, account: activeAccount, tokenBalance: 10000n, allowance: 10000n })
  await assert.rejects(sendWalletAction(activeMock.provider, manifest, activeAccount, 'approve', '1000'), /未开通或已清退/)
  await assert.rejects(sendWalletAction(activeMock.provider, manifest, activeAccount, 'open', '1000'), /未开通或已清退/)
  await assert.rejects(sendWalletAction(activeMock.provider, manifest, activeAccount, 'withdraw'), /已冻结/)
  await assert.rejects(sendWalletAction(createMockWallet({ manifest, account: freshAccount }).provider,
    manifest, freshAccount, 'freeze'), /活跃/)
  await assert.rejects(sendWalletAction(activeMock.provider, manifest, activeAccount, 'settle' as WalletAction), /不支持/)

  for (const drift of [
    { epoch: '2' },
    { phase: 'FROZEN' as const, deadline: '1700086400' },
    { session: manifest.providerA },
    { balance: '9999' },
    { settledA: '1' },
    { settledB: '1' },
    { blockNumber: '1' },
  ]) {
    const drifted = createMockWallet({ manifest, account: activeAccount, snapshot: drift })
    await assert.rejects(sendWalletAction(drifted.provider, manifest, activeAccount, 'freeze'))
    assert(!drifted.calls.some(c => c.method === 'eth_sendTransaction'))
  }
})

test('fixture · walletReceipt 区分 pending、success 与 failed 并校验回执合法性', async () => {
  const { manifest, account } = liveFixture()

  assert.equal(await walletReceipt(createMockWallet({ manifest, account, receipt: null }).provider, TX_HASH), 'pending')
  assert.equal(await walletReceipt(createMockWallet({
    manifest, account, receipt: { blockNumber: null, transactionHash: TX_HASH },
  }).provider, TX_HASH), 'pending')
  assert.equal(await walletReceipt(createMockWallet({
    manifest, account, receipt: { blockNumber: '0x4', status: '0x1', transactionHash: TX_HASH },
  }).provider, TX_HASH), 'success')
  assert.equal(await walletReceipt(createMockWallet({
    manifest, account, receipt: { blockNumber: '0x4', status: '0x0', transactionHash: TX_HASH },
  }).provider, TX_HASH), 'failed')

  const invalidMock = createMockWallet({ manifest, account, receipt: { blockNumber: '0x4', status: '0x2' } })
  await assert.rejects(walletReceipt(invalidMock.provider, '0x1234'), /交易哈希/)
  await assert.rejects(walletReceipt(invalidMock.provider, TX_HASH), /回执状态无效/)

  const mismatchMock = createMockWallet({
    manifest, account, receipt: { blockNumber: '0x4', status: '0x1', transactionHash: OTHER_HASH },
  })
  await assert.rejects(walletReceipt(mismatchMock.provider, TX_HASH), /不匹配/)
})

test('fixture · 正确处理 4001 拒绝、待确认冲突和异常响应且不暴露原始错误文本', async () => {
  const { manifest, account } = liveFixture()

  const rejectedConnect = createMockWallet({
    manifest,
    account,
    errors: { eth_requestAccounts: Object.assign(new Error('User rejected secret detail'), { code: 4001 }) },
  })
  await assert.rejects(inspectWallet(rejectedConnect.provider, manifest, account, true), err => {
    assert(err instanceof Error)
    assert.match(err.message, /取消/)
    assert(!err.message.includes('secret detail'))
    return true
  })

  const nestedRejectedSend = createMockWallet({
    manifest,
    account,
    errors: { eth_sendTransaction: { info: { error: { code: 4001, message: 'MetaMask raw rejection' } } } },
  })
  await assert.rejects(sendWalletAction(nestedRejectedSend.provider, manifest, account, 'freeze'), err => {
    assert(err instanceof Error)
    assert.match(err.message, /取消/)
    assert(!err.message.includes('MetaMask'))
    return true
  })

  const pendingRequest = createMockWallet({
    manifest,
    account,
    errors: { eth_requestAccounts: { code: -32002, message: 'Already processing eth_requestAccounts' } },
  })
  await assert.rejects(inspectWallet(pendingRequest.provider, manifest, account, true), err => {
    assert(err instanceof Error)
    assert.match(err.message, /待确认/)
    assert(!err.message.includes('Already processing'))
    return true
  })

  const rawRpcFailure = createMockWallet({
    manifest,
    account,
    errors: { eth_sendTransaction: new Error('execution reverted: CoreInvalidPhase raw trace') },
  })
  await assert.rejects(sendWalletAction(rawRpcFailure.provider, manifest, account, 'freeze'), err => {
    assert(err instanceof Error)
    assert.match(err.message, /发送链上交易失败/)
    assert(!err.message.includes('CoreInvalidPhase'))
    return true
  })

  const badHashWallet = createMockWallet({ manifest, account, txHash: '0xdeadbeef' })
  await assert.rejects(sendWalletAction(badHashWallet.provider, manifest, account, 'freeze'), /交易哈希/)

  const receiptError = createMockWallet({
    manifest,
    account,
    errors: { eth_getTransactionReceipt: new Error('ECONNREFUSED 127.0.0.1:8545') },
  })
  await assert.rejects(walletReceipt(receiptError.provider, TX_HASH), err => {
    assert(err instanceof Error)
    assert.match(err.message, /无法查询交易回执/)
    assert(!err.message.includes('ECONNREFUSED'))
    return true
  })
})
