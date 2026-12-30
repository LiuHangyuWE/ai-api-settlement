// Web 手动联调专用。只接收公开地址，独立于 E 所需的四个临时钱包和运行目录。
import { mkdir, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getAddress, isAddress, JsonRpcProvider, ZeroAddress } from 'ethers'
import type { JsonRpcApiProvider } from 'ethers'
import { DEFAULT_RPC_URL, INITIAL_TEST_ETH, INITIAL_USER_TOKENS, probeRpcChainId } from '../../chain/core/deploy.ts'
import { deploy } from '../../testing/evm.ts'
import { validId } from '../src/model.mts'
import { parseManifest } from '../src/gateway.mts'

function validate(runId: string, input: string) {
  if (!runId || !validId(runId) || ['demo-local', 'fixture-v1'].includes(runId.toLowerCase())) {
    throw new Error('请指定新的运行编号，使用 1 至 64 位字母、数字、下划线或短横线')
  }
  if (!/^0x[0-9a-f]{40}$/i.test(input) || !isAddress(input) || getAddress(input) === ZeroAddress) {
    throw new Error('请提供本机测试钱包的公开地址，不要传入私钥')
  }
  return getAddress(input)
}

export async function deployForBrowser(rpc: JsonRpcApiProvider, runId: string, input: string, runs = 'runs') {
  const user = validate(runId, input)
  if ((await rpc.getNetwork()).chainId !== 31337n) throw new Error('仅限本机 31337 测试链')
  const accounts: string[] = await rpc.send('eth_accounts', [])
  const others = accounts.map(a => getAddress(a)).filter(a => a !== user)
  if (others.length < 4) throw new Error('请使用带默认测试账户的本机 Hardhat 节点')
  const [operator, session, providerA, providerB] = others
  const signer = await rpc.getSigner(operator)
  const dir = join(runs, runId)
  await mkdir(runs, { recursive: true })
  try { await mkdir(dir) }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('运行编号已存在，请换一个新编号')
    throw e
  }
  try {
    const token = await deploy(signer, 'core/TestToken.sol', 'TestToken', [user, INITIAL_USER_TOKENS])
    const receipt = await token.deploymentTransaction()?.wait()
    if (!receipt) throw new Error('无法读取测试代币部署区块')
    const vault = await deploy(signer, 'ApiVault.sol', 'ApiVault', [await token.getAddress(), providerA, providerB])
    await (await signer.sendTransaction({ to: user, value: INITIAL_TEST_ETH })).wait()
    const manifest = parseManifest(JSON.stringify({
      runId, chainId: '31337', startBlock: String(receipt.blockNumber), user, session, providerA, providerB,
      token: await token.getAddress(), vault: await vault.getAddress(),
    }))
    await writeFile(join(dir, 'deployment.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
    return manifest
  } catch (e) {
    // 只移除本次占用的空目录，保留任何已经落盘的文件。
    await rmdir(dir).catch(() => {})
    throw e
  }
}

if (import.meta.main) {
  const [, , id, user] = process.argv
  try {
    validate(id, user)
    if (await probeRpcChainId(DEFAULT_RPC_URL) !== 31337n) throw new Error('请先启动本机 31337 测试链')
    const rpc = new JsonRpcProvider(DEFAULT_RPC_URL, undefined, { cacheTimeout: -1 })
    try {
      await deployForBrowser(rpc, id, user)
      console.log(`公开文件 runs/${id}/deployment.json\n在仓库根目录启动网关  node gateway/main.ts ${id}`)
    } finally { rpc.destroy() }
  } catch (e) {
    console.error(e instanceof Error ? e.message : '部署失败')
    process.exitCode = 1
  }
}
