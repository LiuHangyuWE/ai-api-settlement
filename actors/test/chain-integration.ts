// From the repository root: npm run compile && node --test actors/test/chain-integration.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { JsonRpcProvider, Wallet, TypedDataEncoder, recoverAddress, type TransactionResponse } from "ethers";
import Fastify from "fastify";
import { network } from "hardhat";
import { deploy } from "../../testing/evm.ts";
import { createGateway } from "../../gateway/gateway.ts";
import { createVaultReader } from "../../gateway/rpc.ts";
import { GatewayError, httpGateway, mountGateway } from "../../protocol/http.ts";
import { closeTypes, domain, voucherDigest } from "../../protocol/typed.ts";
import type { Call, Gateway, SignedVoucher } from "../../protocol/v1.ts";
import { createActors } from "../index.ts";
import { offlineGateway } from "./support.ts";

// Each case owns its RPC server, deployment, two merchants and HTTP gateway.
// No external node, real wallet, existing database or injected snapshot is used.
async function setup(t: TestContext, runId: string) {
  const node = await network.createServer({
    override: { loggingEnabled: false, throwOnTransactionFailures: false }
  }, "127.0.0.1", 0);
  const { port } = await node.listen();
  const url = "http://127.0.0.1:" + port;
  const rpc = new JsonRpcProvider(url, undefined, { cacheTimeout: -1, batchMaxCount: 1, pollingInterval: 50 });
  const dataDir = mkdtempSync(join(tmpdir(), "actors-chain-"));
  const db = new DatabaseSync(":memory:");
  const app = Fastify();
  const cleanup = async () => { await app.close(); db.close(); rpc.destroy(); await node.close(); };
  let closeActors: (() => Promise<void>) | undefined;
  let closeReader: (() => void) | undefined;
  t.after(async () => {
    await closeActors?.();
    closeReader?.();
    await cleanup();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const [deployer, owner, A, B] = await Promise.all([0, 1, 2, 3].map(i => rpc.getSigner(i)));
  const session = Wallet.createRandom();
  const token = await deploy(deployer, "core/TestToken.sol", "TestToken", [owner.address, 10000n]);
  const vault = await deploy(deployer, "ApiVault.sol", "ApiVault", [await token.getAddress(), A.address, B.address]);
  const manifest = {
    runId, chainId: String((await rpc.getNetwork()).chainId), vault: await vault.getAddress(),
    token: await token.getAddress(), startBlock: String((await token.deploymentTransaction()!.wait())!.blockNumber),
    user: owner.address, session: session.address, providerA: A.address, providerB: B.address
  };
  const { user, providerA, providerB } = manifest;
  const reader = createVaultReader(manifest, url);
  closeReader = reader.close;
  await reader.verifyDeployment();
  const api = createGateway({ db, manifest, readSnapshot: reader.readSnapshot });
  mountGateway(app, api);
  const http = httpGateway(await app.listen({ host: "127.0.0.1", port: 0 }));
  const account = () => http.account(user);
  const log = (step: string, fields: object) => t.diagnostic(JSON.stringify({ runId, step, ...fields }));
  const balances = async () => Promise.all([user, manifest.vault, providerA, providerB].map(
    async addr => String(await token.getFunction("balanceOf")(addr))
  ));

  async function receipt(step: string, tx: TransactionResponse, expectedError?: string) {
    const mined = await rpc.getTransactionReceipt(tx.hash);
    assert.ok(mined);
    assert.equal(mined.status, expectedError ? 0 : 1);
    if (expectedError) {
      const trace = await rpc.send("debug_traceTransaction", [tx.hash, {
        disableMemory: true, disableStorage: true, disableStack: true
      }]);
      const data = trace.returnValue.replace(/^0x/, "");
      assert.equal(vault.interface.parseError("0x" + data)?.name, expectedError);
    }
    const block = await mined.getBlock();
    log(step, { hash: tx.hash, block: mined.blockNumber, timestamp: block.timestamp, status: mined.status,
      balances: await balances(), expectedError });
    return block.timestamp;
  }

  const primary = vault.connect(owner);
  assert.deepEqual(await balances(), ["10000", "0", "0", "0"]);
  await receipt("approve", await token.connect(owner).getFunction("approve")(manifest.vault, 10000n));
  await receipt("open", await primary.getFunction("open")(10000n, session.address));
  const opened = await account();
  const epoch = opened.epoch;
  assert.deepEqual([opened.phase, epoch, opened.available], ["ACTIVE", "1", "10000"]);
  assert.deepEqual(await balances(), ["0", "10000", "0", "0"]);
  const open = (gateway: Gateway) => createActors({ manifest, epoch, session, providers: { A, B }, gateway, dataDir });
  let actors = await open(http);
  closeActors = () => actors.close();
  async function reopen(gateway: Gateway = http) {
    await actors.close();
    actors = await open(gateway);
  }
  function call(key: "A" | "B", id: string, units: string, limit: string, mode: Call["mode"] = "SIGN", unitPrice = "100"): Call {
    return {
      request: { user, epoch, provider: key === "A" ? providerA : providerB, limit, requestId: id },
      units, unitPrice, mode
    };
  }
  async function latest(key: "A" | "B") {
    const ticket = await actors.latest(key === "A" ? providerA : providerB);
    assert.ok(ticket);
    return ticket;
  }
  async function ledger(step: string, expected: string[]) {
    const { blockNumber, balance, registeredA, settledA, reserved, available } = await account();
    log(step, { blockNumber, balance, registeredA, settledA, reserved, available });
    assert.deepEqual([balance, registeredA, settledA, reserved, available], expected);
  }
  const settle = (key: "A" | "B") => vault.connect(key === "A" ? A : B).getFunction("settle");
  async function rejectTicket(step: string, key: "A" | "B", ticket: SignedVoucher, reason: string) {
    const before = await balances();
    const snapshot = await reader.readSnapshot(user);
    const submit = settle(key);
    // Explicit gas bypasses estimation so a rejected transaction also has a mined receipt.
    await receipt(step, await submit(ticket, { gasLimit: 500000 }), reason);
    assert.deepEqual(await balances(), before);
    const after = await reader.readSnapshot(user);
    assert.deepEqual({ ...after, blockNumber: snapshot.blockNumber }, snapshot);
  }
  const prepare = () => http.prepareClose(user, epoch);
  const empty = { user, epoch, providerA, providerB, totalA: "0", totalB: "0" };
  return { rpc, app, api, http, reader, primary, manifest, empty, prepare, account, balances, receipt,
    get actors() { return actors; }, reopen, call, latest, ledger, settle, rejectTicket, log, dataDir };
}

test("BASIC | 未交付预留阻止旧清单双签，恢复后商家实收 4500", async t => {
  const f = await setup(t, "BASIC");
  const order = f.call("A", "S1-A", "45", "6000");
  t.mock.method(f.api, "account", async () => { throw new GatewayError("CHAIN_UNAVAILABLE"); }, { times: 1 });
  await assert.rejects(f.actors.invoke(order), { code: "UNVERIFIABLE" });
  await f.reopen();
  await f.ledger("reserved", ["10000", "0", "0", "6000", "4000"]);
  await assert.rejects(f.actors.signClose(f.empty), { code: "CONFLICT" });
  const usage = await f.actors.invoke(order);
  assert.equal(usage.state, "ACCEPTED");
  const ticket = await f.latest("A");
  const confirmation = await f.http.lookup(usage.requestId);
  assert.equal(confirmation.status, "CONFIRMED");
  assert.equal(confirmation.digest, voucherDigest(f.manifest, ticket.voucher));
  f.log("usage", { usage, confirmation });
  await f.ledger("registered", ["10000", "4500", "0", "0", "5500"]);
  await f.receipt("settle-A", await f.settle("A")(ticket));
  assert.deepEqual(await f.balances(), ["0", "5500", "4500", "0"]);
  await f.ledger("paid", ["5500", "4500", "4500", "0", "5500"]);
  const ready = await f.prepare();
  assert.equal(ready.status, "READY");
  assert.deepEqual([ready.list.totalA, ready.list.totalB], ["4500", "0"]);
  await f.actors.signClose(ready.list);
});

test("S1 | 两家同时预留，只有获准方继续消费", async t => {
  const f = await setup(t, "S1");
  const calls = (["A", "B"] as const).map(key => f.call(key, "S1-" + key, "45", "6000"));
  const results = await Promise.allSettled(calls.map(order => f.http.reserve(order.request)));
  const outcomes = results.map(r => r.status === "fulfilled" ? r.value.status : r.reason.code);
  assert.deepEqual([...outcomes].sort(), ["NO_BUDGET", "RESERVED"]);
  f.log("race", { requests: calls.map(c => c.request.requestId), outcomes });
  await f.ledger("reserved", ["10000", "0", "0", "6000", "4000"]);
  const winner = outcomes.indexOf("RESERVED");
  assert.equal((await f.actors.invoke(calls[winner])).state, "ACCEPTED");
  const { registeredA, registeredB, reserved, available } = await f.account();
  f.log("registered", { registeredA, registeredB, reserved, available });
  assert.deepEqual([registeredA, registeredB], winner === 0 ? ["4500", "0"] : ["0", "4500"]);
  assert.deepEqual([reserved, available], ["0", "5500"]);
});

test("S2 | 千笔消费只兑付末票，拒绝改金额、改收款方和重复票", { timeout: 240000 }, async t => {
  const f = await setup(t, "S2");
  for (let i = 1; i <= 1000; i++) {
    const result = await f.actors.invoke(f.call("A", "S2-" + i, "1", "5", "SIGN", "5"));
    assert.equal(result.state, "ACCEPTED");
  }
  const history = await f.actors.history(f.manifest.providerA);
  const sum = history.reduce((total, row) => total + BigInt(row.fee), 0n);
  const confirmed = await f.http.lookup("S2-1000");
  await f.reopen(offlineGateway());
  const ticket = await f.latest("A");
  const { voucher } = ticket;
  assert.deepEqual([history.length, sum, voucher.nonce, voucher.cumulativeAmount], [1000, 5000n, "1000", "5000"]);
  assert.equal(confirmed.digest, voucherDigest(f.manifest, voucher));
  const local = new DatabaseSync(join(f.dataDir, "A.sqlite"), { readOnly: true });
  try {
    const slots = local.prepare("SELECT accepted_id, pending_id FROM ticket_slot").all();
    assert.deepEqual(slots.map(s => [s.accepted_id, s.pending_id]), [["S2-1000", null]]);
    f.log("offline", { count: history.length, total: String(sum), nonce: voucher.nonce, slots, digest: confirmed.digest });
  } finally { local.close(); }
  await f.ledger("registered", ["10000", "5000", "0", "0", "5000"]);
  await f.rejectTicket("amount", "A", { ...ticket, voucher: { ...voucher, cumulativeAmount: "5001" } }, "CoreInvalidSignature");
  await f.rejectTicket("payee", "B", { ...ticket, voucher: { ...voucher, provider: f.manifest.providerB } }, "CoreInvalidSignature");
  await f.receipt("settle-A", await f.settle("A")(ticket));
  await f.rejectTicket("duplicate", "A", ticket, "CoreStaleVoucher");
  await f.ledger("paid", ["5000", "5000", "5000", "0", "5000"]);
  assert.deepEqual(await f.balances(), ["0", "5000", "5000", "0"]);
});

test("S3 / X1 | 旧票等待出块时登记新票，丢回复重开后只兑付差额", async t => {
  const f = await setup(t, "S3");
  await f.actors.invoke(f.call("A", "S3-first", "45", "6000"));
  const first = await f.latest("A");
  await f.rpc.send("evm_setAutomine", [false]);
  try {
    const tx = await f.settle("A")(first, { gasLimit: 500000 });
    assert.equal(await f.rpc.getTransactionReceipt(tx.hash), null);
    const next = f.call("A", "S3-next", "5", "500", "DROP_REPLY");
    assert.equal((await f.actors.invoke(next)).state, "VERIFYING");
    const confirmation = await f.http.lookup(next.request.requestId);
    assert.equal(confirmation.status, "CONFIRMED");
    await f.reopen();
    assert.deepEqual(await f.latest("A"), first);
    assert.equal((await f.actors.recover(next.request.requestId)).state, "ACCEPTED");
    assert.equal(confirmation.digest, voucherDigest(f.manifest, (await f.latest("A")).voucher));
    const receipt = await f.rpc.getTransactionReceipt(tx.hash);
    assert.equal(receipt, null);
    f.log("pending", { hash: tx.hash, receipt, confirmation });
    await f.ledger("before-mine", ["10000", "5000", "0", "0", "5000"]);
    await f.rpc.send("evm_mine", []);
    await f.receipt("first", tx);
  } finally {
    await f.rpc.send("evm_setAutomine", [true]);
  }
  await f.ledger("after-mine", ["5500", "5000", "4500", "0", "5000"]);
  assert.deepEqual(await f.balances(), ["0", "5500", "4500", "0"]);
  const last = await f.latest("A");
  await f.receipt("difference", await f.settle("A")(last));
  await f.ledger("paid", ["5000", "5000", "5000", "0", "5000"]);
  assert.deepEqual(await f.balances(), ["0", "5000", "5000", "0"]);
  await f.rejectTicket("old", "A", first, "CoreStaleVoucher");
  await f.rejectTicket("duplicate", "A", last, "CoreStaleVoucher");
});

for (const runId of ["S4A", "S4B"]) {
  const cooperative = runId === "S4A";
  test(cooperative ? "S4A / X7 | 拒签通知中断后停单，补签并双签退出" :
    "S4B / X3 | 未登记票隔离，恢复后停网关、冻结、兑付和到期提款", async t => {
    const f = await setup(t, runId);
    const { user, providerA, providerB } = f.manifest;
    await f.actors.invoke(f.call("A", runId + "-A", "50", "5000"));
    await f.receipt("settle-A", await f.settle("A")(await f.latest("A")));
    const b = f.call("B", runId + "-B", "15", "1500", cooperative ? "DECLINE" : "SIGN");
    const id = b.request.requestId;
    const interrupted = async () => { throw new GatewayError("RETRY"); };
    if (cooperative) {
      t.mock.method(f.api, "refuse", interrupted, { times: 1 });
      await assert.rejects(f.actors.invoke(b), { code: "UNVERIFIABLE" });
    } else {
      t.mock.method(f.api, "confirm", interrupted, { times: 1 });
      assert.equal((await f.actors.invoke(b)).state, "VERIFYING");
    }
    await f.reopen();
    const { gate, reserved, registeredB } = await f.account();
    assert.deepEqual([gate, reserved, registeredB], ["OPEN", "1500", "0"]);
    assert.equal(await f.actors.latest(providerB), null);
    await assert.rejects(f.actors.signClose({ ...f.empty, totalA: "5000" }), { code: "CONFLICT" });
    if (cooperative) {
      const fresh = f.call("A", "blocked", "1", "100");
      await assert.rejects(f.actors.invoke(fresh), { code: "UNVERIFIABLE" });
      await assert.rejects(f.http.lookup("blocked"), { code: "NOT_FOUND" });
      assert.deepEqual(await f.prepare(), { status: "WAITING", pendingIds: [id] });
    }
    f.log("interrupted", { id, gate, reserved, registeredB });
    assert.equal((await f.actors.recover(id)).state, "ACCEPTED");
    const recovered = await f.account();
    assert.deepEqual([recovered.gate, recovered.registeredA, recovered.registeredB, recovered.reserved],
      [cooperative ? "CLOSING" : "OPEN", "5000", "1500", "0"]);
    assert.deepEqual(await f.balances(), ["0", "5000", "5000", "0"]);
    if (cooperative) {
      const ready = await f.prepare();
      assert.equal(ready.status, "READY");
      const { list } = ready;
      assert.deepEqual([list.totalA, list.totalB], ["5000", "1500"]);
      const { sigA, sigB } = await f.actors.signClose(list);
      const digest = TypedDataEncoder.hash(domain(f.manifest), closeTypes, list);
      const signers = [recoverAddress(digest, sigA), recoverAddress(digest, sigB)];
      assert.deepEqual(signers, [providerA, providerB]);
      f.log("signed", { list, digest, signers });
      await f.receipt("cooperativeExit", await f.primary.getFunction("cooperativeExit")(
        list, sigA, sigB, [await f.latest("B")]
      ));
    } else {
      await f.app.close();
      await assert.rejects(f.account(), { name: "TypeError" });
      await f.reopen(offlineGateway());
      const ticket = await f.latest("B");
      const start = await f.receipt("freeze", await f.primary.getFunction("freeze")());
      const frozen = await f.reader.readSnapshot(user);
      const deadline = Number(frozen.deadline);
      assert.deepEqual([frozen.phase, deadline], ["FROZEN", start + 86400]);
      f.log("frozen", { gatewayReachable: false, deadline });
      const withdraw = f.primary.getFunction("withdraw");
      const early = await f.receipt("early", await withdraw({ gasLimit: 500000 }), "ExitNotDue");
      assert.ok(early < deadline);
      assert.deepEqual(await f.balances(), ["0", "5000", "5000", "0"]);
      const paid = await f.receipt("settle-B", await f.settle("B")(ticket));
      assert.ok(paid < deadline);
      assert.deepEqual(await f.balances(), ["0", "3500", "5000", "1500"]);
      await f.rpc.send("evm_setNextBlockTimestamp", [deadline]);
      assert.equal(await f.receipt("withdraw", await withdraw({ gasLimit: 500000 })), deadline);
    }
    const { phase, balance } = await f.reader.readSnapshot(user);
    f.log("closed", { phase, balance });
    assert.deepEqual([phase, balance], ["CLOSED", "0"]);
    assert.deepEqual(await f.balances(), ["3500", "0", "5000", "1500"]);
  });
}
