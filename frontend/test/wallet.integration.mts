// 从仓库根目录执行 npm run compile && node --test frontend/test/wallet.integration.mts
// 用进程内 Hardhat 测试账户模拟浏览器的钱包授权，不依赖浏览器插件和个人钱包。
import type {} from '@nomicfoundation/hardhat-network-helpers'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Contract } from 'ethers'
import Fastify from 'fastify'
import { artifact, isolatedChain } from '../../testing/evm.ts'
import { closeLedgerDatabase, openLedgerDatabase } from '../../gateway/db.ts'
import { createGateway } from '../../gateway/gateway.ts'
import { httpGateway, mountGateway } from '../../protocol/http.ts'
import type { Phase, SnapshotReader } from '../../protocol/v1.ts'
import { loadAccount, parseManifest, reconcileClosed, sendCommand } from '../src/gateway.mts'
import { deployForBrowser } from '../tools/deployWallet.mts'
import { inspectWallet, sendWalletAction, walletReceipt } from '../src/wallet.mts'
import type { WalletProvider } from '../src/wallet.mts'

test('本地链 · Web 主钱包完成授权、开通、预留、冻结和到期提款，C 通过 HTTP 返回实测快照', async t => {
  const chain = await isolatedChain()
  t.after(() => chain.close())
  const { rpc } = chain
  const [user] = await rpc.send('eth_accounts', []) as string[]
  const runs = await mkdtemp(join(tmpdir(), 'apivault-wallet-'))
  t.after(() => rm(runs, { recursive: true, force: true }))
  const id = 'web-integration'
  await assert.rejects(deployForBrowser(rpc, '../bad', user, runs), /运行编号/)
  await assert.rejects(deployForBrowser(rpc, id, 'bad', runs), /公开地址/)
  await assert.rejects(deployForBrowser(rpc, 'fixture-v1', user, runs), /运行编号/)
  const before = await rpc.getBalance(user)
  const m = await deployForBrowser(rpc, id, user, runs)
  assert((await rpc.getBalance(user)) > before)
  assert.equal(m.user.toLowerCase(), user.toLowerCase())
  assert.deepEqual(await readdir(join(runs, id)), ['deployment.json'])
  assert.deepEqual(parseManifest(await readFile(join(runs, id, 'deployment.json'), 'utf8')), m)
  await assert.rejects(deployForBrowser(rpc, id, user, runs), /已存在/)
  const vault = new Contract(m.vault, artifact('ApiVault.sol', 'ApiVault').abi, rpc)
  const wallet: WalletProvider = { request: ({ method, params }) =>
    rpc.send(method === 'eth_requestAccounts' ? 'eth_accounts' : method, params ?? []) }
  const db = openLedgerDatabase(':memory:', m)
  const phases: Phase[] = ['EMPTY', 'ACTIVE', 'FROZEN', 'CLOSED']
  const readSnapshot: SnapshotReader = async address => {
    const s = await vault.getFunction('getAccountSnapshot')(address)
    return { user: address, phase: phases[Number(s.phase)], session: s.session, epoch: String(s.epoch),
      deadline: String(s.deadline), blockNumber: String(s.blockNumber), balance: String(s.balance),
      settledA: String(s.settledA), settledB: String(s.settledB) }
  }
  async function gateway() {
    const server = Fastify()
    mountGateway(server, createGateway({ db, manifest: m, readSnapshot }))
    const api = httpGateway(await server.listen({ host: '127.0.0.1', port: 0 }))
    return { server, api }
  }
  let { server, api } = await gateway()
  t.after(async () => { await server.close(); closeLedgerDatabase(db) })
  let a = await loadAccount(api, m)
  const state = await inspectWallet(wallet, m, a, true)
  assert.equal(a.phase, 'EMPTY')
  assert.equal(state.balance, '10000')
  assert.equal(state.allowance, '0')
  async function transact(action: 'approve' | 'open' | 'freeze' | 'withdraw', deposit?: string) {
    const hash = await sendWalletAction(wallet, m, a, action, deposit)
    assert.equal(await walletReceipt(wallet, hash), 'success')
    a = await loadAccount(api, m, a)
  }
  await transact('approve', '9000')
  assert.equal((await inspectWallet(wallet, m, a)).allowance, '9000')
  await transact('open', '9000')
  assert.equal(a.available, '9000')
  assert.equal(a.epoch, '1')
  const result = await sendCommand(api, { account: a, manifest: m, calls: [], transfers: [], offset: 0 },
    { type: 'reserve', row: { id: 'web-A-01', state: 'UNKNOWN', limit: '1200', provider: 'A' } })
  assert.equal(result.calls[0].state, 'RESERVED')
  a = await loadAccount(api, m, a)
  assert.equal(a.available, '7800')
  await server.close()
  await assert.rejects(loadAccount(api, m))
  // 关停 HTTP 网关后，只用链上快照完成单方退出。
  const offline = await inspectWallet(wallet, m)
  assert(!('available' in offline.snapshot))
  const freeze = await sendWalletAction(wallet, m, offline.snapshot, 'freeze')
  assert.equal(await walletReceipt(wallet, freeze), 'success')
  const { snapshot: frozen } = await inspectWallet(wallet, m)
  assert.equal(frozen.phase, 'FROZEN')
  await assert.rejects(sendWalletAction(wallet, m, frozen, 'withdraw'), /尚未到期/)
  await chain.helpers.time.increaseTo(Number(frozen.deadline))
  const withdraw = await sendWalletAction(wallet, m, frozen, 'withdraw')
  assert.equal(await walletReceipt(wallet, withdraw), 'success')
  const restarted = await gateway()
  server = restarted.server
  api = restarted.api
  a = await loadAccount(api, m, a)
  assert.equal(a.phase, 'CLOSED')
  assert.equal(a.balance, '0')
  assert.equal((await inspectWallet(wallet, m, a)).balance, '10000')
  const updated = await reconcileClosed(api, { ...result, account: a })
  assert.equal(updated.calls[0].state, 'EXPIRED')
})
