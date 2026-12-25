import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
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
  const runsDir = options.runsDir ?? "runs";
  const buildDir = options.buildDir ?? ".build/chain";
  const vaultSource = options.vaultSource ?? "ApiVault.sol";
  const vaultName = options.vaultName ?? "ApiVault";
  const expectedChainId = options.expectedChainId ?? 31337n;

  const runDir = join(runsDir, runId);
  if (existsSync(runDir)) {
    throw new Error(`运行目录已存在，拒绝覆盖：${runDir}`);
  }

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

  const userWallet = Wallet.createRandom();
  const sessionWallet = Wallet.createRandom();
  const providerAWallet = Wallet.createRandom();
  const providerBWallet = Wallet.createRandom();

  const userAddress = getAddress(userWallet.address);
  const sessionAddress = getAddress(sessionWallet.address);
  const providerAAddress = getAddress(providerAWallet.address);
  const providerBAddress = getAddress(providerBWallet.address);

  // 先部署 TestToken 并给用户铸造 100.00 测试代币（10000 最小单位）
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

  mkdirSync(runsDir, { recursive: true });
  // 使用非递归创建作为原子兜底，防止并发覆盖已有 runId 目录
  mkdirSync(runDir, { recursive: false });

  const deploymentPath = join(runDir, "deployment.json");
  const keysPath = join(runDir, "keys.local.json");
  writeFileSync(deploymentPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  writeFileSync(keysPath, `${JSON.stringify(keys, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });

  return { runDir, deploymentPath, keysPath, manifest };
}

async function main() {
  const runId = validateRunId(process.argv[2]);
  const rpcUrl = process.env.RPC_URL ?? "http://127.0.0.1:8545";
  const rpc = new JsonRpcProvider(rpcUrl, undefined, { batchMaxCount: 1, cacheTimeout: -1 });
  try {
    const deployer = await rpc.getSigner(0);
    const result = await deployRun({ runId, deployer });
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

const isDirectEntry =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectEntry) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[deploy] 失败: ${message}`);
    process.exit(1);
  });
}
