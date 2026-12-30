// 单独执行 node --test actors/test/gateway-integration.ts，依赖 C 的实际网关实现。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { makeError } from "ethers";
import Fastify from "fastify";
import { createGateway } from "../../gateway/gateway.ts";
import { GatewayError, httpGateway, mountGateway } from "../../protocol/http.ts";
import { voucherDigest } from "../../protocol/typed.ts";
import { ActorFixture, TEST_ROOT, assertUsage, offlineGateway, traceGateway } from "./support.ts";

const suite = "D+C HTTP（注入快照）";

async function fixture(t: TestContext) {
  mkdirSync(TEST_ROOT, { recursive: true });
  const fx = new ActorFixture("1", mkdtempSync(join(TEST_ROOT, "http-")));
  const db = new DatabaseSync(":memory:");
  const server = Fastify();
  t.after(async () => {
    await server.close();
    db.close();
    await fx.cleanup();
  });
  const api = createGateway({
    manifest: fx.manifest,
    db,
    readSnapshot: async user => ({
      user, blockNumber: "2", epoch: fx.epoch, session: fx.manifest.session,
      phase: "ACTIVE", deadline: "0", balance: "10000", settledA: "0", settledB: "0"
    })
  });
  mountGateway(server, api);
  const http = httpGateway(await server.listen({ host: "127.0.0.1", port: 0 }));
  const { gateway, trace } = traceGateway(http);
  await fx.open(gateway);
  return { fx, api, http, gateway, trace };
}

for (const stage of ["RESERVING", "RESERVED"] as const) {
  test(`${suite} | 重开时 ${stage} 不可签旧清单，原单结清后才允许双签`, async t => {
    const { fx, api, gateway, http, trace } = await fixture(t);
    const { user, providerA, providerB } = fx.manifest;
    const a = fx.call("A", "45", "100", { requestId: "S1-A" });
    if (stage === "RESERVING") {
      const reserve = http.reserve;
      t.mock.method(http, "reserve", async (request: typeof a.request) => {
        assert.equal((await reserve(request)).status, "RESERVED");
        throw new GatewayError("RETRY");
      }, { times: 3 });
    } else {
      t.mock.method(api, "account", async () => { throw new GatewayError("CHAIN_UNAVAILABLE"); }, { times: 1 });
    }
    await assert.rejects(fx.actors.invoke(a), { code: stage === "RESERVING" ? "RETRY" : "UNVERIFIABLE" });
    await fx.reopen(gateway);
    assert.deepEqual(await http.prepareClose(user, fx.epoch), { status: "WAITING", pendingIds: ["S1-A"] });
    const signA = t.mock.method(fx.providerA, "signTypedData");
    const signB = t.mock.method(fx.providerB, "signTypedData");
    const stale = { user, epoch: fx.epoch, providerA, providerB, totalA: "0", totalB: "0" };
    await assert.rejects(fx.actors.signClose(stale), { code: "CONFLICT" });
    assert.deepEqual([signA.mock.callCount(), signB.mock.callCount()], [0, 0]);
    assert.equal((await fx.actors.invoke(a)).state, "ACCEPTED");
    assert.equal(trace.attempts.confirm, 1);
    const ready = await http.prepareClose(user, fx.epoch);
    assert.equal(ready.status, "READY");
    assert.deepEqual([ready.list.totalA, ready.list.totalB], ["4500", "0"]);
    await fx.actors.signClose(ready.list);
    assert.deepEqual([signA.mock.callCount(), signB.mock.callCount()], [1, 1]);
  });
}

for (const failure of ["DECLINE", "ACTION_REJECTED", "TIMEOUT", "DROP_REFUSE_REPLY"] as const) {
  test(`${suite} | X7 ${failure} 通知中断，重开后拒绝另一家新单，恢复只登记一次`, async t => {
    const { fx, api, gateway, http, trace } = await fixture(t);
    const lostReply = failure === "DROP_REFUSE_REPLY";
    const refuse = api.refuse;
    t.mock.method(api, "refuse", async (...args: Parameters<typeof refuse>) => {
      if (lostReply) await refuse(...args);
      throw new GatewayError("RETRY");
    }, { times: 1 });
    const decline = lostReply || failure === "DECLINE";
    if (!decline) {
      t.mock.method(fx.session, "signTypedData", async () => {
        if (failure === "TIMEOUT") throw Object.assign(new Error("等待签名超时"), { code: "TIMEOUT" });
        throw makeError("refused", "ACTION_REJECTED", { action: "signTypedData", reason: "rejected" });
      }, { times: 1 });
    }
    const a = fx.call("A", "45", "100", { mode: decline ? "DECLINE" : "SIGN" });
    const b = fx.call("B", "1", "5", { limit: "5" });
    await assert.rejects(fx.actors.invoke(a), { code: "UNVERIFIABLE" });
    await fx.reopen(gateway);
    await assert.rejects(fx.actors.invoke(b), { code: "UNVERIFIABLE" });
    assert.equal(trace.attempts.reserve, 1);
    assert.deepEqual(await fx.actors.history(fx.provider("B")), []);
    const before = await http.account(fx.manifest.user);
    assert.deepEqual([before.gate, before.reserved, before.registeredB], [lostReply ? "PAUSED" : "OPEN", "6000", "0"]);
    assert.equal((await fx.actors.recover(a.request.requestId)).state, "ACCEPTED");
    assert.equal((await fx.actors.recover(a.request.requestId)).state, "ACCEPTED");
    assert.deepEqual([trace.attempts.refuse, trace.attempts.confirm], [lostReply ? 1 : 2, 1]);
    assert.equal((await fx.actors.invoke(b)).state, "ACCEPTED");
    const after = await http.account(fx.manifest.user);
    assert.deepEqual([after.registeredA, after.registeredB, after.available], ["4500", "5", "5495"]);
  });
}

test(`${suite} | 新编号超限不占额`, async t => {
  const { fx, http } = await fixture(t);
  const call = fx.call("A", "45", "100", { limit: "4000" });
  await assert.rejects(fx.actors.invoke(call), { code: "OVER_LIMIT" });
  await assert.rejects(http.lookup(call.request.requestId), { code: "NOT_FOUND" });
  const account = await http.account(fx.manifest.user);
  assert.deepEqual([account.reserved, account.available], ["0", "10000"]);
});

for (const source of ["模拟 E", "D"]) {
  test(`${suite} | ${source} 先预留后同号改参，重开后原单仍可登记并准备关账`, async t => {
    const { fx, api, http, gateway, trace } = await fixture(t);
    const call = fx.call("A", "45", "100", { requestId: "S1-A" });
    const { requestId, user, provider } = call.request;
    if (source === "模拟 E") {
      assert.equal((await http.reserve(call.request)).status, "RESERVED");
    } else {
      t.mock.method(api, "account", async () => { throw new GatewayError("CHAIN_UNAVAILABLE"); }, { times: 1 });
      await assert.rejects(fx.actors.invoke(call), { code: "UNVERIFIABLE" });
      await fx.reopen(gateway);
      await assert.rejects(fx.actors.invoke({ ...call, units: "55" }), { code: "CONFLICT" });
      await assert.rejects(fx.actors.invoke({ ...call, units: "90", unitPrice: "50" }), { code: "CONFLICT" });
    }
    const changed = { ...call, request: { ...call.request, limit: "4000" } };
    await assert.rejects(fx.actors.invoke(changed), { code: "CONFLICT" });
    assert.deepEqual(await fx.actors.history(provider), []);
    assert.equal((await http.lookup(requestId)).status, "RESERVED");
    assert.equal((await http.account(user)).reserved, "6000");
    assert.deepEqual(await http.prepareClose(user, fx.epoch), { status: "WAITING", pendingIds: [requestId] });

    await fx.reopen(gateway);
    const accepted = await fx.actors.invoke(call);
    assertUsage(accepted, { requestId, units: "45", unitPrice: "100", fee: "4500", state: "ACCEPTED" });
    assert.deepEqual(await fx.actors.invoke(call), accepted);
    assert.deepEqual(await fx.actors.history(provider), [accepted]);
    assert.equal(trace.attempts.confirm, 1);
    const ready = await http.prepareClose(user, fx.epoch);
    assert.equal(ready.status, "READY");
    assert.deepEqual([ready.list.totalA, ready.list.totalB], ["4500", "0"]);
    await fx.actors.signClose(ready.list);
  });
}

test(`${suite} | 模拟 E 已预留，错误上限的冲突回复全部丢失，重开仍能核对原单`, async t => {
  const { fx, http, gateway, trace } = await fixture(t);
  const call = fx.call("A", "45", "100");
  await http.reserve(call.request);
  const original = http.reserve;
  const lost = t.mock.method(http, "reserve", async (input: typeof call.request) => {
    await assert.rejects(original(input), { code: "CONFLICT" });
    throw new GatewayError("RETRY");
  });
  const wrong = { ...call, request: { ...call.request, limit: "5000" } };
  await assert.rejects(fx.actors.invoke(wrong), { code: "RETRY" });
  lost.mock.restore();
  await fx.reopen(gateway);
  assert.equal((await fx.actors.invoke(call)).state, "ACCEPTED");
  assert.equal(trace.attempts.confirm, 1);
  assert.equal((await http.prepareClose(call.request.user, fx.epoch)).status, "READY");
});

for (const reason of ["DECLINED", "TIMEOUT"] as const) {
  test(`${suite} | X7 签名器触发 ${reason} 后两家停单，补签只登记一次`, async t => {
    const { fx, http, gateway, trace } = await fixture(t);
    const call = fx.call("A", "45", "100");
    const { requestId, user, provider } = call.request;
    t.mock.method(fx.session, "signTypedData", async () => {
      if (reason === "DECLINED") {
        throw makeError("user refused", "ACTION_REJECTED", { action: "signTypedData", reason: "rejected" });
      }
      throw Object.assign(new Error("等待签名超时"), { code: "TIMEOUT" });
    }, { times: 1 });

    assertUsage(await fx.actors.invoke(call), { state: "UNSIGNED", fee: "4500" });
    assert.deepEqual(trace.refuseInputs, [{ requestId, reason }]);
    assert.equal((await http.lookup(requestId)).status, "AWAITING_SIGNATURE");
    const paused = await http.account(user);
    assert.deepEqual([paused.gate, paused.reserved, paused.registeredA], ["PAUSED", "6000", "0"]);
    for (const key of ["A", "B"] as const) {
      const next = fx.call(key, "1", "5", { limit: "5" });
      await assert.rejects(http.reserve(next.request), { code: "NOT_OPEN" });
    }

    await fx.reopen(gateway);
    const accepted = await fx.actors.recover(requestId);
    assertUsage(accepted, { requestId, state: "ACCEPTED", fee: "4500" });
    assert.deepEqual(await fx.actors.recover(requestId), accepted);
    assert.deepEqual(await fx.actors.history(provider), [accepted]);
    assert.deepEqual([trace.attempts.refuse, trace.attempts.confirm], [1, 1]);
    const ticket = await fx.actors.latest(provider);
    assert.ok(ticket);
    assert.equal(ticket.voucher.nonce, "1");
    assert.equal((await http.lookup(requestId)).digest, voucherDigest(fx.manifest, ticket.voucher));
    const open = await http.account(user);
    assert.deepEqual([open.gate, open.reserved, open.registeredA, open.available], ["OPEN", "0", "4500", "5500"]);
  });
}

test(`${suite} | S1 模拟 E 并发预留，只有获准方继续调用`, async t => {
  const { fx, http } = await fixture(t);
  const calls = (["A", "B"] as const).map(key => fx.call(key, "45", "100", { requestId: `S1-${key}` }));
  const { user } = fx.manifest;
  assert.equal((await http.account(user)).available, "10000");
  const results = await Promise.allSettled(calls.map(call => http.reserve(call.request)));
  const outcomes = results.map(r => r.status === "fulfilled" ? r.value.status : r.reason.code);
  assert.deepEqual([...outcomes].sort(), ["NO_BUDGET", "RESERVED"]);
  const winner = calls[outcomes.indexOf("RESERVED")];
  assert.equal((await http.account(user)).available, "4000");
  assertUsage(await fx.actors.invoke(winner), { state: "ACCEPTED", fee: "4500" });
  const account = await http.account(user);
  assert.deepEqual([account.reserved, account.available], ["0", "5500"]);
  assert.equal((await http.lookup(winner.request.requestId)).status, "CONFIRMED");
});

test(`${suite} | X1 登记后丢回复，重开核对摘要再收票`, async t => {
  const { fx, http, gateway, trace } = await fixture(t);
  await fx.actors.invoke(fx.call("A", "45", "100"));
  const next = fx.call("A", "5", "100", { limit: "500", mode: "DROP_REPLY" });
  const { requestId, provider } = next.request;
  assert.equal((await fx.actors.invoke(next)).state, "VERIFYING");
  const receipt = await http.lookup(requestId);
  assert.equal(receipt.status, "CONFIRMED");
  await fx.reopen(gateway);
  assert.equal((await fx.actors.latest(provider))?.voucher.cumulativeAmount, "4500");
  assert.equal((await fx.actors.recover(requestId)).state, "ACCEPTED");
  const ticket = await fx.actors.latest(provider);
  assert.ok(ticket);
  assert.equal(ticket.voucher.cumulativeAmount, "5000");
  assert.equal(voucherDigest(fx.manifest, ticket.voucher), receipt.digest);
  assert.equal(trace.attempts.confirm, 2);
  assert.deepEqual(await http.confirm(requestId, { fee: "500", ticket }), receipt);
  assert.equal((await http.account(fx.manifest.user)).registeredA, "5000");
  assert.equal((await fx.actors.history(provider)).length, 2);
});

test(`${suite} | X3 未登记票在重开后仍不可领取或签清单`, async t => {
  const { fx, api, http, gateway } = await fixture(t);
  t.mock.method(api, "confirm", async () => { throw new GatewayError("RETRY"); }, { times: 1 });
  const call = fx.call("A", "45", "100");
  const { user, providerA, providerB } = fx.manifest;
  assert.equal((await fx.actors.invoke(call)).state, "VERIFYING");
  assert.equal((await http.lookup(call.request.requestId)).status, "RESERVED");
  assert.equal((await http.account(user)).registeredA, "0");
  await fx.reopen(gateway);
  assert.equal(await fx.actors.latest(providerA), null);
  await assert.rejects(fx.actors.signClose({
    user, epoch: fx.epoch, providerA, totalA: "0", providerB, totalB: "0"
  }), { code: "CONFLICT" });
  assert.equal((await fx.actors.recover(call.request.requestId)).state, "ACCEPTED");
  assert.equal((await http.account(user)).registeredA, "4500");
});

test(`${suite} | X7 已开始关账时补签不恢复接单`, async t => {
  const { fx, http } = await fixture(t);
  const call = fx.call("A", "45", "100", { mode: "DECLINE" });
  const { requestId, user, epoch } = call.request;
  assert.equal((await fx.actors.invoke(call)).state, "UNSIGNED");
  assert.deepEqual(await http.prepareClose(user, epoch), { status: "WAITING", pendingIds: [requestId] });
  assert.equal((await fx.actors.recover(requestId)).state, "ACCEPTED");
  const closing = await http.account(user);
  assert.deepEqual([closing.gate, closing.reserved, closing.registeredA], ["CLOSING", "0", "4500"]);
  await assert.rejects(http.reserve(fx.call("B", "1", "5", { limit: "5" }).request), { code: "NOT_OPEN" });
  assert.equal((await http.prepareClose(user, epoch)).status, "READY");
});

test(`${suite} | S2 链下千笔累计，离线重开核对末票摘要`, { timeout: 180000 }, async t => {
  const { fx, http, trace } = await fixture(t);
  for (let i = 1; i <= 1000; i++) {
    const call = fx.call("A", "1", "5", { limit: "5", requestId: `S2-${i}` });
    assertUsage(await fx.actors.invoke(call), { state: "ACCEPTED", fee: "5" });
  }
  const account = await http.account(fx.manifest.user);
  assert.deepEqual([account.registeredA, account.reserved, account.available], ["5000", "0", "5000"]);
  assert.equal(trace.attempts.confirm, 1000);
  const receipt = await http.lookup("S2-1000");
  await fx.reopen(offlineGateway());
  const history = await fx.actors.history(fx.provider("A"));
  assert.equal(history.length, 1000);
  assert.equal(history.reduce((sum, row) => sum + BigInt(row.fee), 0n), 5000n);
  const ticket = await fx.actors.latest(fx.provider("A"));
  assert.ok(ticket);
  assert.deepEqual([ticket.voucher.nonce, ticket.voucher.cumulativeAmount], ["1000", "5000"]);
  assert.equal(voucherDigest(fx.manifest, ticket.voucher), receipt.digest);
});
