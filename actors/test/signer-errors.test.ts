import assert from "node:assert/strict";
import test from "node:test";
import { makeError } from "ethers";
import type { Gateway } from "../../protocol/v1.ts";
import { createActors } from "../index.ts";
import { createFixture, networkError, traceGateway, wrapGateway, type ActorFixture } from "./support.ts";

const rejected = makeError("user refused", "ACTION_REJECTED", {
  action: "signTypedData",
  reason: "rejected"
});
const timeout = Object.assign(new Error("等待签名超时"), { code: "TIMEOUT" });

async function failSigning(fx: ActorFixture, gateway: Gateway, ...failures: Error[]): Promise<void> {
  await fx.actors.close();
  fx.actors = await createActors({
    ...fx.depsFor(gateway),
    session: {
      async signTypedData(...args) {
        const error = failures.shift();
        if (error) throw error;
        return fx.session.signTypedData(...args);
      }
    }
  });
}

for (const [reason, initial, retry] of [
  ["DECLINED", rejected, timeout],
  ["TIMEOUT", timeout, rejected]
] as const) {
  test(`D 签名器 ${initial.code} 暂停两家新单，补签失败不改发已确认的 ${reason}`, async (t) => {
    const fx = await createFixture();
    t.after(() => fx.cleanup());
    const { gateway, trace } = traceGateway(fx.gateway);
    await failSigning(fx, gateway, initial);
    const call = fx.call("A", "45", "100");
    const { requestId } = call.request;
    const unsigned = await fx.actors.invoke(call);
    assert.equal(unsigned.state, "UNSIGNED");
    assert.deepEqual(await fx.actors.invoke(call), unsigned);
    assert.deepEqual(trace.refuseInputs, [{ requestId, reason }]);
    assert.equal(fx.gateway.receiptOf(requestId)?.status, "AWAITING_SIGNATURE");
    assert.equal(fx.gateway.gate, "PAUSED");
    await assert.rejects(fx.actors.invoke(fx.call("A", "1", "100")), { code: "PAIR_PENDING" });
    await assert.rejects(fx.actors.invoke(fx.call("B", "1", "100")), { code: "NOT_OPEN" });
    assert.deepEqual(await fx.actors.history(fx.provider("B")), []);

    await failSigning(fx, gateway, retry);
    assert.deepEqual(await fx.actors.recover(requestId), unsigned);
    assert.equal(trace.attempts.confirm, 0);
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
    const accepted = await fx.actors.recover(requestId);
    assert.equal(accepted.state, "ACCEPTED");
    assert.deepEqual(await fx.actors.recover(requestId), accepted);
    assert.deepEqual(await fx.actors.history(fx.provider("A")), [accepted]);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");
    assert.deepEqual(trace.refuseInputs, [{ requestId, reason }]);
    assert.equal(trace.attempts.confirm, 1);
    assert.equal(fx.gateway.gate, "OPEN");
  });
}

test("D 签名器明确拒绝后通知中断，重开先重试 DECLINED 再签票", async (t) => {
  const fx = await createFixture();
  t.after(() => fx.cleanup());
  let offline = true;
  const { gateway, trace } = traceGateway(wrapGateway(fx.gateway, {
    async refuse(id, input) {
      if (offline) throw networkError();
      return fx.gateway.refuse(id, input);
    }
  }));
  const call = fx.call("A", "45", "100");
  await failSigning(fx, gateway, rejected);
  await assert.rejects(fx.actors.invoke(call), { code: "UNVERIFIABLE" });
  await fx.reopen(gateway);
  await assert.rejects(fx.actors.invoke(call), { code: "UNVERIFIABLE" });
  offline = false;
  trace.events.length = 0;
  assert.equal((await fx.actors.recover(call.request.requestId)).state, "ACCEPTED");
  assert.deepEqual(trace.events, ["lookup", "refuse:DECLINED", "account", "confirm"]);
  assert.deepEqual(trace.refuseInputs.map(input => input.reason), ["DECLINED", "DECLINED"]);
  assert.equal(trace.attempts.confirm, 1);
});

test("D 签名器的 ACTION_REJECTED pending 不视为用户拒签", async (t) => {
  const fx = await createFixture();
  t.after(() => fx.cleanup());
  await failSigning(fx, fx.gateway, makeError("request pending", "ACTION_REJECTED", {
    action: "signTypedData",
    reason: "pending"
  }));
  const call = fx.call("A", "45", "100");
  await assert.rejects(fx.actors.invoke(call), { code: "INTEGRITY" });
  assert.equal(fx.gateway.calls.refuse, 0);
  assert.equal(fx.gateway.calls.confirm, 0);
  assert.equal((await fx.actors.recover(call.request.requestId)).state, "ACCEPTED");
});
