import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ContractFactory,
  JsonRpcProvider,
  Wallet,
  getAddress,
  parseEther,
} from "ethers";
import type { InterfaceAbi, Signer } from "ethers";
import type { Manifest } from "../../protocol/v1.ts";

export const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const INITIAL_USER_TOKENS = 10_000n; // 100.00 枚测试代币（精度 2）
export const INITIAL_TEST_ETH = parseEther("10");
export const DEFAULT_RPC_URL = "http://127.0.0.1:8545";
export const DEFAULT_RPC_TIMEOUT_MS = 5_000;

const REPO_ROOT = resolve(import.meta.dirname, "../..");

export type LocalKeys = {
  user: string;
  session: string;
  providerA: string;
  providerB: string;
};

type CompiledArtifact = {
  abi: InterfaceAbi;
  bytecode: string;
};

export type DeployRunOptions = {
  runId: string;
  deployer: Signer;
  runsDir?: string;
  buildDir?: string;
  vaultSource?: string;
  vaultName?: string;
  expectedChainId?: bigint;
};

export type DeployRunResult = {
  runDir: string;
  deploymentPath: string;
  keysPath: string;
  manifest: Manifest;
};

export function validateRunId(runId: string | undefined): string {
  if (!runId || !RUN_ID_PATTERN.test(runId)) {
    throw new Error(
      "runId 必须为 1-64 位英文字母、数字、下划线或短横线，用法：node chain/core/deploy.ts <runId>",
    );
  }
  return runId;
}

function normalizeFsPath(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  let canonical: string;
  try {
    canonical = realpathSync(targetPath);
  } catch {
    canonical = resolve(targetPath);
  }
  return platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function isMainModule(
  metaUrl: string,
  entryArg: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!entryArg) return false;
  const selfPath = normalizeFsPath(fileURLToPath(metaUrl), platform);
  const argPath = normalizeFsPath(resolve(entryArg), platform);
  return selfPath === argPath;
}

/**
 * 在构造 JsonRpcProvider 前快速探测本地链可用性与 chainId，
 * 避免 8545 未启动时 ethers 默认后台无限重试导致部署进程挂起。
 */
export async function probeRpcChainId(
  rpcUrl: string,
  timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
): Promise<bigint> {
  let response: Response;
  try {
    response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`无法连接本地链 ${rpcUrl}（请先运行 npm run chain）：${detail}`);
  }
  if (!response.ok) {
    throw new Error(`本地链 RPC ${rpcUrl} 返回异常 HTTP 状态 ${response.status}`);
  }
  const payload = (await response.json()) as {
    result?: unknown;
    error?: { message?: string };
  };
  if (payload.error || typeof payload.result !== "string" || !/^0x[0-9a-fA-F]+$/.test(payload.result)) {
    throw new Error(
      `本地链 RPC ${rpcUrl} 返回无效 eth_chainId 响应：${payload.error?.message ?? JSON.stringify(payload)}`,
    );
  }
  return BigInt(payload.result);
}

function loadArtifact(buildDir: string, relativeSol: string, contractName: string): CompiledArtifact {
  const artifactPath = join(buildDir, relativeSol, `${contractName}.json`);
  if (!existsSync(artifactPath)) {
    throw new Error(
      `缺少合约编译产物 ${artifactPath}，请先在仓库根目录运行 npm run compile`,
    );
  }
  const parsed = JSON.parse(readFileSync(artifactPath, "utf8")) as CompiledArtifact;
  if (!parsed.abi || !parsed.bytecode || parsed.bytecode === "0x") {
    throw new Error(`合约产物无效：${artifactPath}`);
  }
  return parsed;
}

export async function deployRun(options: DeployRunOptions): Promise<DeployRunResult> {
  const runId = validateRunId(options.runId);
  const runsDir = options.runsDir ?? join(REPO_ROOT, "runs");
  const buildDir = options.buildDir ?? join(REPO_ROOT, ".build", "chain");
  const vaultSource = options.vaultSource ?? "ApiVault.sol";
  const vaultName = options.vaultName ?? "ApiVault";
  const expectedChainId = options.expectedChainId ?? 31337n;

  const provider = options.deployer.provider;
  if (!provider) {
    throw new Error("部署签名器未绑定 RPC Provider");
  }
  const network = await provider.getNetwork();
  if (network.chainId !== expectedChainId) {
    throw new Error(
      `链 ID 不匹配：期望 ${expectedChainId.toString()}，实际 ${network.chainId.toString()}`,
    );
  }

  const tokenArtifact = loadArtifact(buildDir, "core/TestToken.sol", "TestToken");
  const vaultArtifact = loadArtifact(buildDir, vaultSource, vaultName);

  // 在发起链上交易前先原子占位运行目录，防止并发覆盖并避免浪费链上交易
  mkdirSync(runsDir, { recursive: true });
  const runDir = join(runsDir, runId);
  try {
    mkdirSync(runDir, { recursive: false });
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "EEXIST") {
      throw new Error(`运行目录已存在，拒绝覆盖：${runDir}`);
    }
    throw err;
  }

  try {
    const userWallet = Wallet.createRandom();
    const sessionWallet = Wallet.createRandom();
    const providerAWallet = Wallet.createRandom();
    const providerBWallet = Wallet.createRandom();

    const userAddress = getAddress(userWallet.address);
    const sessionAddress = getAddress(sessionWallet.address);
    const providerAAddress = getAddress(providerAWallet.address);
    const providerBAddress = getAddress(providerBWallet.address);

    // 先部署 TestToken 并给用户铸造 100.00 测试代币（10000 最小单位）
    // startBlock 取本次部署的首个区块（即 TestToken 部署块，ApiVault 位于其下一区块；快照读取应针对 latest）
    const tokenFactory = new ContractFactory(
      tokenArtifact.abi,
      tokenArtifact.bytecode,
      options.deployer,
    );
    const token = await tokenFactory.deploy(userAddress, INITIAL_USER_TOKENS);
    await token.waitForDeployment();
    const tokenTx = token.deploymentTransaction();
    if (!tokenTx) {
      throw new Error("无法获取 TestToken 部署交易");
    }
    const tokenReceipt = await tokenTx.wait();
    if (!tokenReceipt) {
      throw new Error("无法获取 TestToken 部署回执");
    }
    const startBlock = BigInt(tokenReceipt.blockNumber);
    const tokenAddress = getAddress(await token.getAddress());

    // 部署组合合约 ApiVault（不替用户开通，金库初始未入金）
    const vaultFactory = new ContractFactory(
      vaultArtifact.abi,
      vaultArtifact.bytecode,
      options.deployer,
    );
    const vault = await vaultFactory.deploy(tokenAddress, providerAAddress, providerBAddress);
    await vault.waitForDeployment();
    const vaultAddress = getAddress(await vault.getAddress());

    // 为需要发交易的本机测试身份准备测试 ETH
    for (const recipient of [userAddress, providerAAddress, providerBAddress]) {
      const tx = await options.deployer.sendTransaction({
        to: recipient,
        value: INITIAL_TEST_ETH,
      });
      await tx.wait();
    }

    // 部署后核对初始状态：用户持有 10000 最小单位，金库和两家商家均为 0，用户尚未开通
    const decimals = (await token.getFunction("decimals")()) as bigint;
    const userBalance = (await token.getFunction("balanceOf")(userAddress)) as bigint;
    const vaultBalance = (await token.getFunction("balanceOf")(vaultAddress)) as bigint;
    const providerABalance = (await token.getFunction("balanceOf")(providerAAddress)) as bigint;
    const providerBBalance = (await token.getFunction("balanceOf")(providerBAddress)) as bigint;
    const snapshot = (await vault.getFunction("getAccountSnapshot")(userAddress)) as {
      epoch: bigint;
      phase: bigint;
      balance: bigint;
    };

    if (
      decimals !== 2n ||
      userBalance !== INITIAL_USER_TOKENS ||
      vaultBalance !== 0n ||
      providerABalance !== 0n ||
      providerBBalance !== 0n ||
      snapshot.epoch !== 0n ||
      snapshot.phase !== 0n ||
      snapshot.balance !== 0n
    ) {
      throw new Error("部署后初始状态校验失败");
    }

    const manifest: Manifest = {
      runId,
      chainId: network.chainId.toString(),
      token: tokenAddress,
      vault: vaultAddress,
      startBlock: startBlock.toString(),
      user: userAddress,
      session: sessionAddress,
      providerA: providerAAddress,
      providerB: providerBAddress,
    };

    const keys: LocalKeys = {
      user: userWallet.privateKey,
      session: sessionWallet.privateKey,
      providerA: providerAWallet.privateKey,
      providerB: providerBWallet.privateKey,
    };

    // 先写入 keys.local.json，最后写入 deployment.json，确保外部读取到 deployment.json 时私钥文件已完整落盘
    const keysPath = join(runDir, "keys.local.json");
    const deploymentPath = join(runDir, "deployment.json");
    writeFileSync(keysPath, `${JSON.stringify(keys, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    writeFileSync(deploymentPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });

    return { runDir, deploymentPath, keysPath, manifest };
  } catch (err) {
    // 仅清理本次新建但未完成落盘的运行目录，避免残留半成品阻塞重跑
    rmSync(runDir, { recursive: true, force: true });
    throw err;
  }
}

async function main() {
  const runId = validateRunId(process.argv[2]);
  const rpcUrl = process.env.RPC_URL ?? DEFAULT_RPC_URL;
  const expectedChainId = 31337n;

  const detectedChainId = await probeRpcChainId(rpcUrl);
  if (detectedChainId !== expectedChainId) {
    throw new Error(
      `链 ID 不匹配：期望 ${expectedChainId.toString()}，实际 ${detectedChainId.toString()}`,
    );
  }

  const rpc = new JsonRpcProvider(rpcUrl, detectedChainId, {
    staticNetwork: true,
    batchMaxCount: 1,
    cacheTimeout: -1,
  });
  try {
    const deployer = await rpc.getSigner(0);
    const result = await deployRun({ runId, deployer, expectedChainId });
    // 仅输出公开部署信息，严禁打印私钥
    console.log(
      JSON.stringify(
        {
          deployment: result.deploymentPath,
          manifest: result.manifest,
        },
        null,
        2,
      ),
    );
  } finally {
    rpc.destroy();
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[deploy] 失败: ${message}`);
    process.exit(1);
  });
}
