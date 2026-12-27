import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import Fastify from "fastify";
import { AbiCoder, ZeroAddress, id } from "ethers";
import { httpGateway } from "../../protocol/http.ts";
import type { Snapshot } from "../../protocol/v1.ts";
import { sample } from "../../testing/sample.ts";
import { DeploymentMismatchError } from "../db.ts";
import { startGateway } from "../main.ts";

type RpcRequest = { id: number; method: string; params: unknown[] };

// 仅替换 EVM 的 JSON-RPC 响应。网关走真实的 ABI 解码、HTTP、签名检查和临时 SQLite 文件。
async function fixture(t: TestContext) {
  const { manifest, snapshot } = sample();
  const runsRoot = await mkdtemp(join(tmpdir(), "gateway-runtime-"));
  const runDir = join(runsRoot, manifest.runId);
  const deployment = join(runDir, "deployment.json");
  const calls: string[] = [];
  const state = {
    chainId: "0x7a69",
    noCode: "",
    offline: false,
    snapshots: new Map([[snapshot.user.toLowerCase(), snapshot]]),
  };
  const rpc = Fastify();
  const instances = new Set<Awaited<ReturnType<typeof startGateway>>>();
  t.after(async () => {
    for (const server of instances) await server.close();
    await rpc.close();
    await rm(runsRoot, { recursive: true, force: true });
  });
  await mkdir(runDir);
  await writeFile(deployment, JSON.stringify(manifest));

  const altVault = "0x1111111111111111111111111111111111111111";
  rpc.post<{ Body: RpcRequest }>("/", async (req) => {
    const { method, params, id: requestId } = req.body;
    const ok = (result: string) => ({ jsonrpc: "2.0", id: requestId, result });
    if (method === "eth_chainId") return ok(state.chainId);
    if (method === "eth_getCode") {
      const addr = String(params[0]).toLowerCase();
      assert.ok([manifest.token.toLowerCase(), manifest.vault.toLowerCase(), altVault].includes(addr));
      return ok(addr === state.noCode ? "0x" : "0x6000");
    }
    assert.equal(method, "eth_call");
    const call = params[0] as { data: string; to: string };
    assert.equal(call.to.toLowerCase(), manifest.vault.toLowerCase());
    assert.equal(call.data.slice(0, 10), id("getAccountSnapshot(address)").slice(0, 10));
    const user = "0x" + call.data.slice(-40).toLowerCase();
    calls.push(user);
    if (state.offline) {
      return { jsonrpc: "2.0", id: requestId, error: { code: -32000, message: "offline" } };
    }
    const row = state.snapshots.get(user);
    assert.ok(row, "unexpected user");
    return ok(
      AbiCoder.defaultAbiCoder().encode(
        ["uint256", "uint256", "address", "uint8", "uint256", "uint256", "uint256", "uint256"],
        [
          row.blockNumber,
          row.epoch,
          row.session,
          ["EMPTY", "ACTIVE", "FROZEN", "CLOSED"].indexOf(row.phase),
          row.deadline,
          row.balance,
          row.settledA,
          row.settledB,
        ],
      ),
    );
  });

  const rpcUrl = await rpc.listen({ host: "127.0.0.1", port: 0 });

  async function start(port = 0, extra: { refreshIntervalMs?: number } = {}) {
    const server = await startGateway(manifest.runId, {
      runsRoot,
      rpcUrl,
      port,
      ...extra,
    });
    instances.add(server);
    return {
      ...server,
      client: httpGateway(server.url),
      port: Number(new URL(server.url).port),
    };
  }

  return { start, state, deployment, calls, rpcUrl, runsRoot };
}

test("C 运行入口 | 非法运行编号、部署错配、错链、无代码地址与 CLI 错参拒启", async (t) => {
  const { manifest } = sample();
  const f = await fixture(t);

  await assert.rejects(startGateway("../escape", { runsRoot: f.runsRoot }), /runId/);
  await writeFile(f.deployment, JSON.stringify({ ...manifest, runId: "other-id" }));
  await assert.rejects(f.start(), /runId/);
  await writeFile(f.deployment, JSON.stringify({ ...manifest, providerA: manifest.providerB }));
  await assert.rejects(f.start(), /distinct/);
  await writeFile(f.deployment, JSON.stringify({ ...manifest, token: manifest.vault }));
  await assert.rejects(f.start(), /distinct/);
  await writeFile(f.deployment, JSON.stringify(manifest));

  f.state.chainId = "0x1";
  await assert.rejects(f.start(), /chain ID/);
  f.state.chainId = "0x7a69";

  for (const role of ["token", "vault"] as const) {
    f.state.noCode = manifest[role].toLowerCase();
    await assert.rejects(f.start(), new RegExp(role));
  }
  f.state.noCode = "";
  assert.deepEqual(f.calls, []);

  // 验证 CLI 入口（node gateway/main.ts）参数缺失或非法 runId 时返回非零退出码。
  const noArg = spawnSync(process.execPath, ["gateway/main.ts"], { encoding: "utf8" });
  assert.notEqual(noArg.status, 0);
  const badArg = spawnSync(process.execPath, ["gateway/main.ts", "../escape"], { encoding: "utf8" });
  assert.notEqual(badArg.status, 0);
});

test("C 运行入口 | 先开网关再入金，验证登记后、拒签中、已关账三类重启与错库拒启", async (t) => {
  const { manifest, snapshot, reservation, a45, b15, confirmed } = sample();
  const f = await fixture(t);
  const user = manifest.user.toLowerCase();
  const reqB = {
    ...reservation,
    requestId: "v1-b-001",
    provider: manifest.providerB,
    limit: "1500",
  };

  // 启动时账户尚未开通（EMPTY）：可查不可接单。
  f.state.snapshots.set(user, {
    ...snapshot,
    blockNumber: "1",
    phase: "EMPTY",
    epoch: "0",
    session: ZeroAddress,
    balance: "0",
  });
  const first = await f.start();
  const initial = await first.client.account(user);
  assert.equal(initial.runId, manifest.runId);
  assert.equal(initial.gate, "UNAVAILABLE");
  assert.equal(initial.available, null);

  // 开通入金后完成一笔登记（4500），验证“登记后”重启恢复 OPEN 与 5500 可用额。
  f.state.snapshots.set(user, snapshot);
  await first.client.reserve(reservation);
  assert.deepEqual(
    await first.client.confirm(reservation.requestId, { fee: "4500", ticket: a45 }),
    confirmed,
  );
  await Promise.all([first.close(), first.close()]);

  const afterConfirmRestart = await f.start(first.port);
  const openRestored = await afterConfirmRestart.client.account(user);
  assert.deepEqual(
    [openRestored.gate, openRestored.registeredA, openRestored.reserved, openRestored.available],
    ["OPEN", "4500", "0", "5500"],
  );
  assert.deepEqual(await afterConfirmRestart.client.lookup(reservation.requestId), confirmed);

  // 发起 B 预留并拒签，验证“拒签中”重启保持 PAUSED 且上限继续占用。
  await afterConfirmRestart.client.reserve(reqB);
  assert.equal(
    (await afterConfirmRestart.client.refuse(reqB.requestId, { reason: "TIMEOUT" })).status,
    "AWAITING_SIGNATURE",
  );
  await afterConfirmRestart.close();

  const afterRefuseRestart = await f.start(first.port);
  const pausedRestored = await afterRefuseRestart.client.account(user);
  assert.deepEqual(
    [pausedRestored.gate, pausedRestored.reserved, pausedRestored.available],
    ["PAUSED", "1500", null],
  );
  assert.deepEqual(await afterRefuseRestart.client.prepareClose(user, "1"), {
    status: "WAITING",
    pendingIds: [reqB.requestId],
  });
  await afterRefuseRestart.close();

  // 篡改 deployment.json 的金库地址（即便链上有代码）尝试重启已有库，必须由库身份校验拒启且不损坏原库。
  await writeFile(
    f.deployment,
    JSON.stringify({ ...manifest, vault: "0x1111111111111111111111111111111111111111" }),
  );
  await assert.rejects(f.start(first.port), DeploymentMismatchError);
  await writeFile(f.deployment, JSON.stringify(manifest));

  // 恢复原 deployment.json 后验证“已关账”重启仍保持 CLOSING 与待补列表。
  f.state.snapshots.set(user, { ...snapshot, blockNumber: "3", balance: "5500", settledA: "4500" });
  const afterCloseRestart = await f.start(first.port);
  const closingRestored = await afterCloseRestart.client.account(user);
  assert.deepEqual(
    [
      closingRestored.registeredA,
      closingRestored.settledA,
      closingRestored.reserved,
      closingRestored.gate,
      closingRestored.available,
    ],
    ["4500", "4500", "1500", "CLOSING", null],
  );
  assert.deepEqual(await afterCloseRestart.client.prepareClose(user, "1"), {
    status: "WAITING",
    pendingIds: [reqB.requestId],
  });
  // B 完成补签登记 1500（registeredB=1500, settledB=0），随后用户单方冻结并到期提款，B 错过窗口未兑付。
  await afterCloseRestart.client.confirm(reqB.requestId, { fee: "1500", ticket: b15 });
  await afterCloseRestart.close();

  // 单方清退后（phase=CLOSED, balance=0, settledA=4500, settledB=0 < registeredB=1500），
  // 重启核账不得因已退余款将差额误判为 NEGATIVE_AVAILABLE 拒启。
  f.state.snapshots.set(user, {
    ...snapshot,
    blockNumber: "4",
    phase: "CLOSED",
    balance: "0",
    settledA: "4500",
    settledB: "0",
  });
  const afterUnilateralWithdraw = await f.start(first.port);
  const closedAcc = await afterUnilateralWithdraw.client.account(user);
  assert.deepEqual(
    [
      closedAcc.phase,
      closedAcc.gate,
      closedAcc.available,
      closedAcc.registeredA,
      closedAcc.settledA,
      closedAcc.registeredB,
      closedAcc.settledB,
      closedAcc.reserved,
    ],
    ["CLOSED", "CLOSED", null, "4500", "4500", "1500", "0", "0"],
  );
});

test("C 运行入口 | 恢复前核实所有用户，过期预留清理，链断开、错链与主动刷新均正常处理", async (t) => {
  const { snapshot, reservation } = sample();
  const f = await fixture(t);
  const other = "0x0000000000000000000000000000000000000020";
  const secondUser: Snapshot = { ...snapshot, user: other };
  f.state.snapshots.set(other, secondUser);

  const first = await f.start();
  const another = { ...reservation, user: other, requestId: "runtime-other" };
  await first.client.reserve(another);
  await first.close();

  f.state.snapshots.set(other, { ...secondUser, blockNumber: "3", phase: "CLOSED", balance: "0" });
  f.calls.length = 0;
  const second = await f.start(first.port);
  assert.deepEqual(new Set(f.calls), new Set([snapshot.user.toLowerCase(), other]));
  assert.equal((await second.client.lookup(another.requestId)).status, "EXPIRED");

  f.state.offline = true;
  const historical = await second.client.account(snapshot.user);
  assert.equal(historical.gate, "UNAVAILABLE");
  assert.equal(historical.available, null);
  await assert.rejects(second.client.reserve(reservation), { code: "CHAIN_UNAVAILABLE" });

  f.state.offline = false;
  f.state.chainId = "0x1";
  await assert.rejects(second.client.reserve(reservation), { code: "CHAIN_UNAVAILABLE" });

  f.state.chainId = "0x7a69";
  assert.equal((await second.client.reserve(reservation)).status, "RESERVED");
  await second.close();

  // 已经有历史记录也不能跳过首次核账。
  f.state.offline = true;
  await assert.rejects(f.start(first.port), /快照/);

  // 启用可选主动刷新：链上清退后无需回执即可被后台刷新同步并将旧预留标为 EXPIRED。
  f.state.offline = false;
  const third = await f.start(first.port, { refreshIntervalMs: 30 });
  assert.equal((await third.client.account(snapshot.user)).available, "4000");
  f.state.snapshots.set(snapshot.user.toLowerCase(), {
    ...snapshot,
    blockNumber: "4",
    phase: "CLOSED",
    balance: "0",
  });
  let status = "RESERVED";
  for (let i = 0; i < 30; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    status = (await third.client.lookup(reservation.requestId)).status;
    if (status === "EXPIRED") break;
  }
  assert.equal(status, "EXPIRED");
  await third.close();
});

test("C 运行入口 | 端口被占时启动失败，既有服务不受影响，释放后可重试", async (t) => {
  const f = await fixture(t);
  const first = await f.start();
  await assert.rejects(f.start(first.port), { code: "EADDRINUSE" });
  assert.equal((await first.client.account(sample().snapshot.user)).available, "10000");
  await first.close();
  const second = await f.start(first.port);
  assert.equal((await second.client.account(sample().snapshot.user)).available, "10000");
});
