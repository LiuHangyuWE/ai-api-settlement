import test from "node:test";
import assert from "node:assert/strict";
import { ActorError } from "../index.ts";
import { createFixture, networkError, wrapGateway } from "./support.ts";

test("D 商家 B 的拒签通知中断时 A 不能开新单，已预留订单仍能完成", async t => {
  const fx = await createFixture();
  t.after(() => fx.cleanup());
  const existing = fx.call("A", "1", "5");
  await fx.gateway.reserve({
    ...existing.request, user: fx.manifest.user.toLowerCase(), provider: fx.provider("A").toLowerCase()
  });
  await fx.reopen(wrapGateway(fx.gateway, { refuse: async () => { throw networkError(); } }));
  const b = fx.call("B", "1", "5", { limit: "5", mode: "DECLINE" });
  await assert.rejects(fx.actors.invoke(b), { code: "UNVERIFIABLE" });
  await fx.reopen();
  const fresh = fx.call("A", "1", "5");
  await assert.rejects(fx.actors.invoke(fresh), { code: "UNVERIFIABLE" });
  assert.equal(fx.gateway.requests.has(fresh.request.requestId), false);
  assert.equal((await fx.actors.invoke(existing)).state, "ACCEPTED");
  assert.equal((await fx.actors.recover(b.request.requestId)).state, "ACCEPTED");
  assert.equal((await fx.actors.invoke(fresh)).state, "ACCEPTED");
});

test("D DECLINE → UNSIGNED → recover：活跃期补签只收一次，票号与费用不重复", async () => {
  const fx = await createFixture();
  try {
    const call = fx.call("A", "45", "100", { limit: "6000", mode: "DECLINE" });
    const declined = await fx.actors.invoke(call);
    assert.deepEqual(declined, {
      requestId: call.request.requestId,
      units: "45",
      unitPrice: "100",
      fee: "4500",
      state: "UNSIGNED"
    });
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
    assert.equal(fx.gateway.receipts.get(call.request.requestId)?.status, "AWAITING_SIGNATURE");
    assert.equal(fx.gateway.calls.refuse, 1);
    assert.equal(fx.gateway.calls.confirm, 0);
    assert.deepEqual(
      (await fx.actors.history(fx.provider("A"))).map((item) => [item.state, item.fee]),
      [["UNSIGNED", "4500"]]
    );

    const recovered = await fx.actors.recover(call.request.requestId);
    assert.equal(recovered.state, "ACCEPTED");
    assert.equal(fx.gateway.calls.refuse, 1);
    assert.equal(fx.gateway.calls.confirm, 1);
    assert.equal(fx.gateway.calls.account, 2);
    assert.equal(fx.gateway.calls.lookup, 1);
    assert.equal(fx.gateway.calls.reserve, 1);
    assert.equal(fx.gateway.calls.prepareClose, 0);

    const latest = await fx.actors.latest(fx.provider("A"));
    assert.equal(latest?.voucher.nonce, "1");
    assert.equal(latest?.voucher.cumulativeAmount, "4500");
    const history = await fx.actors.history(fx.provider("A"));
    assert.equal(history.length, 1);
    assert.equal(history[0].state, "ACCEPTED");
    assert.equal(history[0].fee, "4500");

    // Repeating recover is offline/idempotent for an already accepted request.
    const again = await fx.actors.recover(call.request.requestId);
    assert.equal(again.state, "ACCEPTED");
    assert.equal(fx.gateway.calls.lookup, 1);
    assert.equal(fx.gateway.calls.confirm, 1);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.nonce, "1");
  } finally {
    await fx.cleanup();
  }
});

test("D 拒签补签受链上阶段约束：FROZEN 时不签不登记，恢复 ACTIVE 后才补签", async () => {
  const fx = await createFixture();
  try {
    const call = fx.call("A", "45", "100", { limit: "6000", mode: "DECLINE" });
    assert.equal((await fx.actors.invoke(call)).state, "UNSIGNED");

    fx.gateway.setPhase("FROZEN", "FROZEN");
    const frozenAttempt = await fx.actors.recover(call.request.requestId);
    assert.equal(frozenAttempt.state, "UNSIGNED");
    assert.equal(fx.gateway.calls.confirm, 0);
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
    assert.equal((await fx.actors.history(fx.provider("A")))[0].state, "UNSIGNED");

    // PAUSED is expected after a refusal and does not block an in-flight补签.
    fx.gateway.setPhase("ACTIVE", "PAUSED");
    const recovered = await fx.actors.recover(call.request.requestId);
    assert.equal(recovered.state, "ACCEPTED");
    assert.equal(fx.gateway.calls.confirm, 1);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");
  } finally {
    await fx.cleanup();
  }
});

test("D 拒签通知中断：invoke 保留 REFUSING；recover 先补发通知再补签一次", async () => {
  const fx = await createFixture();
  try {
    let failRefuse = true;
    const gateway = wrapGateway(fx.gateway, {
      refuse: async (id, input) => {
        if (failRefuse) {
          failRefuse = false;
          throw networkError("refuse reply lost");
        }
        return fx.gateway.refuse(id, input);
      }
    });
    await fx.reopen(gateway);
    const call = fx.call("A", "45", "100", { limit: "6000", mode: "DECLINE" });
    await assert.rejects(
      fx.actors.invoke(call),
      (error: unknown) => error instanceof ActorError && error.code === "UNVERIFIABLE"
    );
    assert.equal(fx.gateway.calls.confirm, 0);
    assert.equal(fx.gateway.calls.refuse, 0);
    assert.equal(fx.gateway.receipts.get(call.request.requestId)?.status, "RESERVED");
    assert.equal((await fx.actors.history(fx.provider("A")))[0].state, "UNSIGNED");

    const recovered = await fx.actors.recover(call.request.requestId);
    assert.equal(recovered.state, "ACCEPTED");
    assert.equal(fx.gateway.calls.refuse, 1);
    assert.equal(fx.gateway.calls.confirm, 1);
    assert.equal(fx.gateway.calls.reserve, 1);
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");
  } finally {
    await fx.cleanup();
  }
});

test("D DROP_REPLY：恢复前仍是 4500，恢复后变 5000，且同账户对下一单被拦", async () => {
  const fx = await createFixture();
  try {
    const first = fx.call("A", "45", "100", { limit: "6000" });
    const second = fx.call("A", "5", "100", { limit: "1000", mode: "DROP_REPLY" });
    assert.equal((await fx.actors.invoke(first)).state, "ACCEPTED");
    const oldTicket = await fx.actors.latest(fx.provider("A"));
    assert.equal(oldTicket?.voucher.cumulativeAmount, "4500");

    const dropped = await fx.actors.invoke(second);
    assert.equal(dropped.state, "VERIFYING");
    assert.equal(fx.gateway.calls.confirm, 2);
    assert.equal(fx.gateway.receipts.get(second.request.requestId)?.status, "CONFIRMED");

    assert.deepEqual(await fx.actors.latest(fx.provider("A")), oldTicket);
    assert.deepEqual(
      (await fx.actors.history(fx.provider("A"))).map((item) => [item.requestId, item.state]),
      [
        [first.request.requestId, "ACCEPTED"],
        [second.request.requestId, "VERIFYING"]
      ]
    );

    // A pending ticket blocks only the next order at the same merchant.
    const blocked = fx.call("A", "1", "100", { limit: "100" });
    await assert.rejects(
      fx.actors.invoke(blocked),
      (error: unknown) => error instanceof ActorError && error.code === "PAIR_PENDING"
    );
    assert.equal(fx.gateway.calls.reserve, 2);
    assert.equal(fx.gateway.calls.confirm, 2);

    const recovered = await fx.actors.recover(second.request.requestId);
    assert.equal(recovered.state, "ACCEPTED");
    assert.equal(fx.gateway.calls.lookup, 1);
    assert.equal(fx.gateway.calls.confirm, 2);
    const latest = await fx.actors.latest(fx.provider("A"));
    assert.equal(latest?.voucher.nonce, "2");
    assert.equal(latest?.voucher.cumulativeAmount, "5000");
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 2);
    assert.deepEqual(
      (await fx.actors.history(fx.provider("A"))).map((item) => item.state),
      ["ACCEPTED", "ACCEPTED"]
    );

    // Once the previous ticket is accepted, the pair can continue.
    const next = await fx.actors.invoke(fx.call("A", "1", "100", { limit: "100" }));
    assert.equal(next.state, "ACCEPTED");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.nonce, "3");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "5100");
  } finally {
    await fx.cleanup();
  }
});

test("D 确认超时：未登记时 recover 原样重发同一张票，不重新交付", async () => {
  const fx = await createFixture();
  try {
    let failBeforeCommit = true;
    const sent: Array<{ fee: string; ticket: unknown }> = [];
    const gateway = wrapGateway(fx.gateway, {
      confirm: async (id, input) => {
        sent.push(structuredClone(input));
        if (failBeforeCommit) {
          failBeforeCommit = false;
          throw networkError();
        }
        return fx.gateway.confirm(id, input);
      }
    });
    await fx.reopen(gateway);

    const call = fx.call("A", "45", "100", { limit: "6000" });
    const first = await fx.actors.invoke(call);
    assert.equal(first.state, "VERIFYING");
    assert.equal(fx.gateway.calls.confirm, 0);
    assert.equal(fx.gateway.calls.reserve, 1);
    assert.equal(fx.gateway.receipts.get(call.request.requestId)?.status, "RESERVED");
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
    assert.equal(sent.length, 1);

    const recovered = await fx.actors.recover(call.request.requestId);
    assert.equal(recovered.state, "ACCEPTED");
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1], sent[0]);
    assert.equal(fx.gateway.calls.confirm, 1);
    assert.equal(fx.gateway.calls.reserve, 1);
    assert.equal(fx.gateway.calls.lookup, 1);
    assert.equal(fx.gateway.calls.account, 2);
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.nonce, "1");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");
  } finally {
    await fx.cleanup();
  }
});

test("D 确认已落账但回复丢失：旧票保留，recover 查摘要后换新票且不再 confirm", async () => {
  const fx = await createFixture();
  try {
    let loseReply = true;
    const gateway = wrapGateway(fx.gateway, {
      confirm: async (id, input) => {
        const receipt = await fx.gateway.confirm(id, input);
        if (loseReply) {
          loseReply = false;
          throw networkError();
        }
        return receipt;
      }
    });
    await fx.reopen(gateway);

    const call = fx.call("A", "45", "100", { limit: "6000" });
    const usage = await fx.actors.invoke(call);
    assert.equal(usage.state, "VERIFYING");
    assert.equal(fx.gateway.calls.confirm, 1);
    assert.equal(fx.gateway.receipts.get(call.request.requestId)?.status, "CONFIRMED");
    assert.equal(await fx.actors.latest(fx.provider("A")), null);

    const recovered = await fx.actors.recover(call.request.requestId);
    assert.equal(recovered.state, "ACCEPTED");
    assert.equal(fx.gateway.calls.confirm, 1);
    assert.equal(fx.gateway.calls.lookup, 1);
    assert.equal(fx.gateway.calls.account, 1);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
  } finally {
    await fx.cleanup();
  }
});

test("D 丢回复后无法核实：保留旧票与暂存票；核实后恢复", async () => {
  const fx = await createFixture();
  try {
    let lookupUnavailable = false;
    const gateway = wrapGateway(fx.gateway, {
      lookup: async (id) => {
        if (lookupUnavailable) throw networkError("lookup unavailable");
        return fx.gateway.lookup(id);
      }
    });
    await fx.reopen(gateway);

    const first = fx.call("A", "45", "100", { limit: "6000" });
    assert.equal((await fx.actors.invoke(first)).state, "ACCEPTED");
    const oldTicket = await fx.actors.latest(fx.provider("A"));
    const second = fx.call("A", "5", "100", { limit: "1000", mode: "DROP_REPLY" });
    assert.equal((await fx.actors.invoke(second)).state, "VERIFYING");

    lookupUnavailable = true;
    const duringOutage = await fx.actors.recover(second.request.requestId);
    assert.equal(duringOutage.state, "VERIFYING");
    assert.deepEqual(await fx.actors.latest(fx.provider("A")), oldTicket);
    assert.equal((await fx.actors.history(fx.provider("A")))[1].state, "VERIFYING");

    lookupUnavailable = false;
    assert.equal((await fx.actors.recover(second.request.requestId)).state, "ACCEPTED");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "5000");
  } finally {
    await fx.cleanup();
  }
});

test("D 摘要不符：不得替换 latest，并记录 ANOMALY 阻止自动继续", async () => {
  const fx = await createFixture();
  try {
    let tamperLookup = false;
    const gateway = wrapGateway(fx.gateway, {
      lookup: async (id) => {
        const receipt = await fx.gateway.lookup(id);
        if (tamperLookup && receipt.status === "CONFIRMED") {
          return { ...receipt, digest: `0x${"ab".repeat(32)}` };
        }
        return receipt;
      }
    });
    await fx.reopen(gateway);
    assert.equal((await fx.actors.invoke(fx.call("A", "45", "100", { limit: "6000" }))).state, "ACCEPTED");
    const oldTicket = await fx.actors.latest(fx.provider("A"));
    const second = fx.call("A", "5", "100", { limit: "1000", mode: "DROP_REPLY" });
    assert.equal((await fx.actors.invoke(second)).state, "VERIFYING");

    tamperLookup = true;
    await assert.rejects(
      fx.actors.recover(second.request.requestId),
      (error: unknown) => error instanceof ActorError && error.code === "INTEGRITY"
    );
    assert.deepEqual(await fx.actors.latest(fx.provider("A")), oldTicket);
    assert.equal((await fx.actors.history(fx.provider("A")))[1].state, "VERIFYING");
    const lookupCount = fx.gateway.calls.lookup;
    await assert.rejects(
      fx.actors.recover(second.request.requestId),
      (error: unknown) => error instanceof ActorError && error.code === "ANOMALY"
    );
    assert.equal(fx.gateway.calls.lookup, lookupCount);
  } finally {
    await fx.cleanup();
  }
});

test("D 冻结竞态：未登记的 pending 不再重发或新签；已 CONFIRMED 的票仍可本地收妥", async () => {
  const fx = await createFixture();
  try {
    let failBeforeCommit = true;
    const gateway = wrapGateway(fx.gateway, {
      confirm: async (id, input) => {
        if (failBeforeCommit) {
          failBeforeCommit = false;
          throw networkError();
        }
        return fx.gateway.confirm(id, input);
      }
    });
    await fx.reopen(gateway);
    const call = fx.call("A", "45", "100", { limit: "6000" });
    assert.equal((await fx.actors.invoke(call)).state, "VERIFYING");
    assert.equal(await fx.actors.latest(fx.provider("A")), null);

    fx.gateway.setPhase("FROZEN", "FROZEN");
    const frozen = await fx.actors.recover(call.request.requestId);
    assert.equal(frozen.state, "VERIFYING");
    assert.equal(fx.gateway.calls.confirm, 0);
    assert.equal(fx.gateway.calls.account, 2);
    assert.equal(await fx.actors.latest(fx.provider("A")), null);

    // A previously confirmed 4500 ticket remains usable after the gateway is already frozen.
    const fx2 = await createFixture();
    try {
      const accepted = fx2.call("A", "45", "100", { limit: "6000" });
      assert.equal((await fx2.actors.invoke(accepted)).state, "ACCEPTED");
      const dropped = fx2.call("A", "5", "100", { limit: "1000", mode: "DROP_REPLY" });
      assert.equal((await fx2.actors.invoke(dropped)).state, "VERIFYING");
      fx2.gateway.setPhase("FROZEN", "FROZEN");
      const afterFreeze = await fx2.actors.recover(dropped.request.requestId);
      assert.equal(afterFreeze.state, "ACCEPTED");
      assert.equal(fx2.gateway.calls.confirm, 2);
      assert.equal((await fx2.actors.latest(fx2.provider("A")))?.voucher.cumulativeAmount, "5000");
    } finally {
      await fx2.cleanup();
    }
  } finally {
    await fx.cleanup();
  }
});
