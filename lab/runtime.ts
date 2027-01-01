import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "node:net";
import { pathToFileURL } from "node:url";
import { Wallet, getAddress, isAddress } from "ethers";
import type { Actors, CreateActors, Manifest } from "../protocol/v1.ts";
import { httpGateway } from "../protocol/http.ts";
import { uint } from "../protocol/typed.ts";
import { expectedFor, inputsFor } from "./expected.ts";
import { EvidenceWriter, revisionOf } from "./evidence.ts";
import { applyRunFailure } from "./failure.ts";
import { waitGateway } from "./gateway-wait.ts";
import { assertRunId, parseCaseId } from "./ids.ts";
import { waitForExit } from "./process.ts";
import type { CaseId } from "./ids.ts";
import { RealChainOps } from "./real-chain.ts";
import type { LocalKeys } from "./real-chain.ts";
import { scenarios } from "./scenarios.ts";
import { startStatusServer } from "./status-server.ts";
import type { StatusServer } from "./status-server.ts";
import type {
  GatewayControl, LabDeps, LabResult, Step,
} from "./types.ts";
import { compareExpected, formatMismatches, messageOf, poll } from "./verify.ts";

export type RunOptions = {
  cwd?: string;
  rpcUrl?: string;
  gatewayPort?: number;
  statusPort?: number;
};

type ManagedProcess = {
  child: ChildProcess;
  output: string;
  exited: boolean;
  exit: Promise<number | null>;
  label: string;
};

const MAX_OUTPUT = 20000;

function appendTail(current: string, chunk: Buffer): string {
  const next = current + chunk.toString("utf8");
  return next.length > MAX_OUTPUT ? next.slice(-MAX_OUTPUT) : next;
}

function spawnManaged(
  label: string, command: string, args: string[], cwd: string, includeOutput: boolean,
): ManagedProcess {
  const child = spawn(command, args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  const managed: ManagedProcess = {
    child,
    output: "",
    exited: false,
    label,
    exit: Promise.resolve(null),
  };
  if (includeOutput) {
    child.stdout?.on("data", (chunk: Buffer) => { managed.output = appendTail(managed.output, chunk); });
    child.stderr?.on("data", (chunk: Buffer) => { managed.output = appendTail(managed.output, chunk); });
  }
  managed.exit = new Promise<number | null>(resolve => {
    child.once("exit", code => {
      managed.exited = true;
      resolve(code);
    });
  });
  return managed;
}

async function stopManaged(managed: ManagedProcess, timeoutMs = 10000): Promise<void> {
  if (managed.exited) return;
  managed.child.kill();
  if (await waitForExit(managed.exit, timeoutMs)) return;
  managed.child.kill("SIGKILL");
  if (!await waitForExit(managed.exit, 3000)) throw new Error(managed.label + " 无法停止");
}

function tail(output: string): string {
  const text = output.trim();
  return text.length > 4000 ? text.slice(-4000) : text;
}

async function runCommand(cwd: string, args: string[], timeoutMs: number, label: string): Promise<string> {
  const managed = spawnManaged(label, process.execPath, args, cwd, true);
  const timer = setTimeout(() => {
    if (!managed.exited) managed.child.kill();
  }, timeoutMs);
  try {
    const code = await managed.exit;
    if (code !== 0) {
      throw new Error(label + " 失败（退出码 " + String(code) + "）：" + tail(managed.output));
    }
    return managed.output;
  } finally {
    clearTimeout(timer);
  }
}

export function portOpen(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ port, host });
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(800, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function waitPortClosed(port: number, timeoutMs = 10000): Promise<void> {
  await poll(() => portOpen(port), open => !open, timeoutMs, 100);
}

function requireFile(cwd: string, relative: string, owner: string, purpose: string): void {
  if (!existsSync(join(cwd, relative))) {
    throw new Error(owner + " 的 " + relative + " 尚未实现，E 无法" + purpose);
  }
}

function requiredText(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== "string" || !value) {
    throw new Error("deployment.json 缺少字段 " + field);
  }
  return value;
}

function readManifest(runsDir: string, runId: string): Manifest {
  const path = join(runsDir, "deployment.json");
  if (!existsSync(path)) throw new Error("A 没有写出 runs/" + runId + "/deployment.json");
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const fields = ["runId", "chainId", "token", "vault", "startBlock", "user", "session", "providerA", "providerB"];
  for (const field of fields) requiredText(raw, field);
  if (raw.runId !== runId) throw new Error("deployment.json 的 runId 与本轮不一致");
  const addresses = ["token", "vault", "user", "session", "providerA", "providerB"] as const;
  for (const field of addresses) {
    if (!isAddress(String(raw[field]))) throw new Error("deployment.json 的 " + field + " 不是合法地址");
  }
  const providerA = getAddress(String(raw.providerA));
  const providerB = getAddress(String(raw.providerB));
  if (providerA.toLowerCase() === providerB.toLowerCase()) {
    throw new Error("deployment.json 的两家服务商地址相同");
  }
  return {
    runId,
    chainId: uint(String(raw.chainId)).toString(),
    token: getAddress(String(raw.token)),
    vault: getAddress(String(raw.vault)),
    startBlock: uint(String(raw.startBlock)).toString(),
    user: getAddress(String(raw.user)),
    session: getAddress(String(raw.session)),
    providerA,
    providerB,
  };
}

function readKeys(runsDir: string, manifest: Manifest): LocalKeys {
  const path = join(runsDir, "keys.local.json");
  if (!existsSync(path)) throw new Error("A 没有写出本轮临时钱包文件");
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const fields = ["user", "session", "providerA", "providerB"] as const;
  const keys = {} as LocalKeys;
  for (const field of fields) {
    const value = raw[field];
    if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error("临时钱包文件字段 " + field + " 格式不正确");
    }
    keys[field] = value;
  }
  const expected: Record<keyof LocalKeys, string> = {
    user: manifest.user,
    session: manifest.session,
    providerA: manifest.providerA,
    providerB: manifest.providerB,
  };
  for (const field of fields) {
    const derived = new Wallet(keys[field]).address;
    if (derived.toLowerCase() !== expected[field].toLowerCase()) {
      throw new Error("临时钱包 " + field + " 与 deployment.json 的地址不一致");
    }
  }
  return keys;
}

async function probeChainId(rpcUrl: string, timeoutMs = 5000): Promise<bigint> {
  let response: Response;
  try {
    response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error("无法连接本地链 " + rpcUrl + "：" + messageOf(error));
  }
  if (!response.ok) throw new Error("本地链 RPC 返回 HTTP " + response.status);
  const payload = await response.json() as { result?: unknown; error?: { message?: string } };
  if (typeof payload.result !== "string" || !/^0x[0-9a-fA-F]+$/.test(payload.result)) {
    throw new Error("本地链 RPC 返回无效 eth_chainId：" + (payload.error?.message ?? JSON.stringify(payload)));
  }
  return BigInt(payload.result);
}

export async function runIntegrated(
  caseValue: string, runValue: string, options: RunOptions = {},
): Promise<LabResult> {
  const caseId: CaseId = parseCaseId(caseValue);
  const runId = assertRunId(runValue);
  const cwd = options.cwd ?? process.cwd();
  const rpcUrl = options.rpcUrl ?? "http://127.0.0.1:8545";
  const gatewayPort = options.gatewayPort ?? 3001;
  const statusPort = options.statusPort ?? 3000;
  const runsDir = join(cwd, "runs", runId);
  if (existsSync(runsDir)) {
    throw new Error("运行目录已存在，请换一个新的 runId：" + runsDir);
  }

  const evidenceDir = join(runsDir, "evidence");
  const writer = new EvidenceWriter(evidenceDir);
  const steps: Step[] = [];
  const state: Record<string, unknown> = {
    caseId, runId, stage: "starting", startedAt: new Date().toISOString(),
    rpcUrl, gatewayPort, statusPort,
  };
  const result: LabResult = {
    caseId,
    runId,
    revision: revisionOf(cwd),
    mode: "integrated",
    inputs: { caseId, runId, rpcUrl },
    steps,
    expected: expectedFor(caseId),
    actual: null,
    passed: null,
    evidence: [],
    error: null,
  };
  let statusServer: StatusServer | null = null;
  let chain: RealChainOps | null = null;
  let gatewayProcess: ManagedProcess | null = null;
  let actors: (Actors & { close?: () => Promise<void> }) | null = null;
  const gatewayUrl = "http://127.0.0.1:" + gatewayPort;
  const gateway = httpGateway(gatewayUrl);
  let cleanupError: string | null = null;
  let scenarioStarted = false;

  try {
    if (statusPort !== 0 && await portOpen(statusPort)) {
      throw new Error("端口 " + statusPort + " 已被占用，E 不会停止未知进程");
    }
    statusServer = await startStatusServer({
      port: statusPort,
      getState: () => state,
      getResult: () => (result.passed !== null || result.error !== null ? result : null),
    });

    state.stage = "checking-chain";
    requireFile(cwd, "chain/core/deploy.ts", "A", "启动部署脚本");
    requireFile(cwd, "gateway/main.ts", "C", "启动网关");
    requireFile(cwd, "actors/index.ts", "D", "创建客户端与商家模块");

    const detectedChainId = await probeChainId(rpcUrl);
    if (detectedChainId !== 31337n) {
      throw new Error("8545 的链 ID 不是 31337，实际为 " + detectedChainId.toString());
    }
    steps.push({ action: "检查本地 8545 节点和链 ID", actor: "E", detail: { rpcUrl } });
    await runCommand(cwd, ["tools/compile.mjs"], 180000, "编译合约");

    state.stage = "deploying";
    steps.push({ action: "运行 A 的部署脚本", actor: "A", detail: { runId } });
    await runCommand(cwd, ["chain/core/deploy.ts", runId], 180000, "A 部署");
    const manifest = readManifest(runsDir, runId);
    const keys = readKeys(runsDir, manifest);
    result.inputs = inputsFor(caseId, manifest);

    state.stage = "verifying-deployment";
    chain = new RealChainOps({ cwd, rpcUrl, manifest, keys });
    const chainId = await chain.getChainId();
    if (chainId !== manifest.chainId) {
      throw new Error("部署清单链 ID 与 8545 不一致：" + manifest.chainId + " != " + chainId);
    }
    if ((await chain.getCode(manifest.token)) === "0x") throw new Error("清单中的代币地址没有代码");
    if ((await chain.getCode(manifest.vault)) === "0x") throw new Error("清单中的金库地址没有代码");
    if (BigInt(await chain.latestBlockNumber()) < BigInt(manifest.startBlock)) {
      throw new Error("清单的 startBlock 高于当前区块");
    }
    const userBalance = await chain.tokenBalance(manifest.user);
    if (userBalance !== "10000") throw new Error("部署后用户初始代币不是 10000，实际为 " + userBalance);
    if (await chain.tokenBalance(manifest.providerA) !== "0"
      || await chain.tokenBalance(manifest.providerB) !== "0") {
      throw new Error("部署后服务商初始代币余额不是 0");
    }
    if (await chain.vaultTokenBalance() !== "0") throw new Error("部署后金库初始余额不是 0");
    await writer.save("deployment-check.json", { manifest, userBalance });

    state.stage = "opening";
    steps.push({ action: "主钱包授权并开通 100", actor: "user" });
    const opened = await chain.approveAndOpen("10000");
    const openedSnapshot = await poll(
      () => chain!.snapshot(manifest.user),
      value => value.phase === "ACTIVE" && value.epoch === "1" && value.balance === "10000",
      10000,
    );
    await writer.save("open.json", { ...opened, snapshot: openedSnapshot });

    state.stage = "starting-gateway";
    if (await portOpen(gatewayPort)) {
      throw new Error("端口 " + gatewayPort + " 已被占用，E 不会停止未知进程");
    }
    steps.push({ action: "启动 C 的网关", actor: "C", detail: { runId, port: gatewayPort } });
    gatewayProcess = spawnManaged(
      "网关", process.execPath, ["gateway/main.ts", runId], cwd, true,
    );
    state.stage = "waiting-gateway";
    let readyAccount;
    const readyController = new AbortController();
    try {
      readyAccount = await Promise.race([
        waitGateway(gatewayUrl, manifest, 60000, readyController.signal),
        gatewayProcess.exit.then(code => {
          throw new Error("网关进程提前退出（退出码 " + String(code) + "）：" + tail(gatewayProcess!.output));
        }),
      ]);
    } catch (error) {
      if (gatewayProcess && !gatewayProcess.exited) {
        throw new Error(messageOf(error) + "；网关输出：" + tail(gatewayProcess.output));
      }
      throw error;
    } finally {
      readyController.abort();
    }
    await writer.save("gateway-ready.json", readyAccount);

    state.stage = "starting-actors";
    steps.push({ action: "导入 D 并创建客户端与两家服务商", actor: "D" });
    const actorsModule = await import(pathToFileURL(join(cwd, "actors", "index.ts")).href) as {
      createActors?: CreateActors;
    };
    if (typeof actorsModule.createActors !== "function") {
      throw new Error("actors/index.ts 没有导出 createActors");
    }
    actors = await actorsModule.createActors({
      manifest,
      epoch: "1",
      gateway,
      dataDir: join(runsDir, "actors"),
      session: chain.sessionSigner,
      providers: { A: chain.providerASigner, B: chain.providerBSigner },
    });

    state.stage = "running";
    const gatewayControl: GatewayControl = {
      stop: async () => {
        if (!gatewayProcess) throw new Error("E 没有启动网关，不能停止");
        await stopManaged(gatewayProcess);
        await waitPortClosed(gatewayPort);
      },
      reachable: () => portOpen(gatewayPort),
    };
    const deps: LabDeps = {
      runId,
      revision: result.revision,
      mode: "integrated",
      manifest,
      gateway,
      actors,
      chain,
      gatewayControl,
      evidence: (name, data) => writer.save(name, data),
      steps,
      syncTimeoutMs: 30000,
    };
    scenarioStarted = true;
    steps.push({ action: "开始执行业务场景", actor: "E", detail: { caseId } });
    const observation = await scenarios[caseId](deps);
    result.actual = observation.actual;
    result.passed = compareExpected(result.expected, result.actual).length === 0;
    if (!result.passed) {
      result.error = "结果不符合预期：" + formatMismatches(compareExpected(result.expected, result.actual));
    }
    steps.push({ action: "核对演练结果", actor: "E", detail: { passed: result.passed } });
  } catch (error) {
    applyRunFailure(result, scenarioStarted, error);
  } finally {
    state.stage = "cleanup";
    if (chain) {
      try {
        await chain.setAutomine(true);
      } catch (error) {
        cleanupError = cleanupError ?? "恢复自动出块失败：" + messageOf(error);
      }
    }
    if (gatewayProcess) {
      try {
        await stopManaged(gatewayProcess);
      } catch (error) {
        cleanupError = cleanupError ?? messageOf(error);
      }
    }
    if (actors && typeof actors.close === "function") {
      try {
        await actors.close();
      } catch (error) {
        cleanupError = cleanupError ?? messageOf(error);
      }
    }
    chain?.destroy();
    result.steps = steps;
    result.evidence = [...writer.files];
    if (cleanupError && result.error === null) result.error = cleanupError;
    if (cleanupError && result.passed === true) result.passed = false;
    try {
      await writer.writeResult(result);
    } finally {
      if (statusServer) {
        try {
          await statusServer.close();
        } catch {
          // 状态服务关闭失败不影响已写入的结果。
        }
      }
    }
  }
  return result;
}
