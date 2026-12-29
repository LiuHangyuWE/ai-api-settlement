import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { GatewayError } from "../../protocol/http.ts";
import type { Call } from "../../protocol/v1.ts";
import {
  createFixture,
  networkError,
  traceGateway,
  wrapGateway,
  type ActorFixture
} from "./support.ts";

function originalCall(fx: ActorFixture): Call {
  const call = fx.call("A", "45", "100", { limit: "6000" });
  // MemoryGateway compares reservation fields literally. Use D's canonical addresses.
  call.request.user = call.request.user.toLowerCase();
  call.request.provider = call.request.provider.toLowerCase();
  return call;
}

async function assertUndelivered(fx: ActorFixture, call: Call) {
  assert.equal(fx.gateway.requests.size, 1);
  assert.deepEqual(fx.gateway.requests.get(call.request.requestId), call.request);
  assert.equal(fx.gateway.receiptOf(call.request.requestId)?.status, "RESERVED");
  assert.equal(fx.gateway.calls.confirm, 0);
  assert.equal(fx.gateway.calls.refuse, 0);
  for (const provider of [fx.provider("A"), fx.provider("B")]) {
    assert.deepEqual(await fx.actors.history(provider), []);
    assert.equal(await fx.actors.latest(provider), null);
  }
}

async function assertOriginalAcceptedOnce(fx: ActorFixture, call: Call) {
  await fx.reopen();
  const usage = await fx.actors.invoke(call);
  assert.deepEqual(usage, {
    requestId: call.request.requestId,
    units: "45", unitPrice: "100", fee: "4500", state: "ACCEPTED"
  });
  assert.deepEqual(await fx.actors.invoke(call), usage);
  assert.deepEqual(await fx.actors.history(fx.provider("A")), [usage]);
  assert.deepEqual(await fx.actors.history(fx.provider("B")), []);
  const ticket = await fx.actors.latest(fx.provider("A"));
  assert.equal(ticket?.voucher.nonce, "1");
  assert.equal(ticket?.voucher.cumulativeAmount, "4500");
  assert.equal(fx.gateway.requests.size, 1);
  assert.equal(fx.gateway.calls.confirm, 1);
  assert.equal(fx.gateway.receiptOf(call.request.requestId)?.status, "CONFIRMED");
}

// Only the S1 handoff of an already granted reservation is simulated here.
for (const [field, expected] of [
  ["limit", "CONFLICT"],
  ["provider", "CONFLICT"],
  ["units", "OVER_LIMIT"]
] as const) {
  test(`D 接收 E 预留：首次调用改 ${field} 且超限，${expected} 不阻断原单`, async (t) => {
    const fx = await createFixture();
    t.after(() => fx.cleanup());
    const call = originalCall(fx);
    await fx.gateway.reserve(call.request);
    const { gateway, trace } = traceGateway(fx.gateway);
    await fx.reopen(gateway);
    const bad = structuredClone(call);
    if (field === "limit") bad.request.limit = "4499";
    else {
      bad.units = "61";
      if (field === "provider") bad.request.provider = fx.provider("B").toLowerCase();
    }
    await assert.rejects(fx.actors.invoke(bad), { code: expected });
    assert.deepEqual(trace.events, ["lookup", "reserve"]);
    assert.deepEqual(trace.reserveInputs, [bad.request]);
    if (field === "units") {
      const db = new DatabaseSync(join(fx.dataDir, "A.sqlite"), { readOnly: true });
      try {
        assert.equal(db.prepare("SELECT code FROM anomaly_log WHERE request_id = ?").get(call.request.requestId)?.code, "OVER_LIMIT");
      } finally {
        db.close();
      }
    }
    await assertUndelivered(fx, call);
    await assertOriginalAcceptedOnce(fx, call);
  });
}

for (const failure of ["account", "reserve"] as const) {
  const title = failure === "account" ? "账户无法核实" : "预留已落账但回执持续丢失";
  test(`D 首次调用${title}：重开后仍按原商家、上限、用量和单价核对`, async (t) => {
    const fx = await createFixture();
    t.after(() => fx.cleanup());
    const call = originalCall(fx);
    const interrupted = wrapGateway(fx.gateway, failure === "account" ? {
      account: async () => { throw new GatewayError("CHAIN_UNAVAILABLE"); }
    } : {
      reserve: async (request) => {
        await fx.gateway.reserve(request);
        throw networkError();
      }
    });
    const { gateway, trace } = traceGateway(interrupted);
    await fx.reopen(gateway);
    await assert.rejects(fx.actors.invoke(call), (error: unknown) => {
      if (!(error instanceof Error) || !("code" in error)) return false;
      return error.code === "UNVERIFIABLE" || (failure === "reserve" && error.code === "ECONNRESET");
    });
    assert.ok(trace.attempts[failure] > 0);
    await assertUndelivered(fx, call);

    await fx.reopen();
    const beforeRetry = { ...fx.gateway.calls };
    for (const changed of [
      { request: { ...call.request, limit: "4499" } },
      { request: { ...call.request, limit: "7000" } },
      { units: "61" },
      { unitPrice: "150" },
      { units: "44" },
      { unitPrice: "99" },
      { units: "50", unitPrice: "90" }, // Same fee as the original.
      { mode: "DECLINE" as const },
      { request: { ...call.request, provider: fx.provider("B") } }
    ]) {
      await assert.rejects(fx.actors.invoke({ ...call, ...changed }), { code: "CONFLICT" });
    }
    if (failure === "account") assert.deepEqual(fx.gateway.calls, beforeRetry);
    await assertUndelivered(fx, call);
    await assertOriginalAcceptedOnce(fx, call);
  });
}

test("D 超限时查询中断：不能把未知编号判成新号，重开仍能继续 E 的预留", async (t) => {
  const fx = await createFixture();
  t.after(() => fx.cleanup());
  const call = originalCall(fx);
  await fx.gateway.reserve(call.request);
  const { gateway, trace } = traceGateway(wrapGateway(fx.gateway, {
    lookup: async () => { throw networkError(); }
  }));
  await fx.reopen(gateway);
  const bad = { ...call, request: { ...call.request, limit: "4499" } };
  await assert.rejects(fx.actors.invoke(bad), { code: "UNVERIFIABLE" });
  assert.ok(trace.attempts.lookup > 0);
  assert.equal(trace.attempts.reserve, 0);
  await assertUndelivered(fx, call);
  await assertOriginalAcceptedOnce(fx, call);
});

test("D 新号超限：查询重试返回 NOT_FOUND 后才能记住拒绝，始终不占额", async (t) => {
  const fx = await createFixture();
  t.after(() => fx.cleanup());
  const call = fx.call("B", "45", "100", { limit: "4499" });
  await fx.reopen(wrapGateway(fx.gateway, {
    lookup: async () => { throw new GatewayError("RETRY"); }
  }));
  await assert.rejects(fx.actors.invoke(call), { code: "UNVERIFIABLE" });
  await fx.reopen();
  await assert.rejects(fx.actors.invoke(call), { code: "OVER_LIMIT" });
  await assert.rejects(fx.actors.invoke(call), { code: "OVER_LIMIT" });
  assert.equal(fx.gateway.calls.lookup, 1);
  assert.equal(fx.gateway.calls.reserve, 0);
  assert.equal(fx.gateway.requests.size, 0);
  assert.deepEqual(await fx.actors.history(fx.provider("B")), []);
});
