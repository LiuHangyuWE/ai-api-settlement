import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { GatewayError } from "../../protocol/http.ts";
import { ActorError } from "../index.ts";
import { createFixture, wrapGateway } from "./support.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("D SIGN：先预留再交付，确认前 latest 为空，确认后收票 4500", async () => {
  const fx = await createFixture();
  try {
    const confirmSeen = deferred();
    const confirmRelease = deferred();
    const gateway = wrapGateway(fx.gateway, {
      confirm: async (id, input) => {
        confirmSeen.resolve();
        await confirmRelease.promise;
        return fx.gateway.confirm(id, input);
      }
    });
    await fx.reopen(gateway);

    const call = fx.call("A", "45", "100", { limit: "6000" });
    const running = fx.actors.invoke(call);
    await confirmSeen.promise;

    assert.equal(await fx.actors.latest(fx.provider("A")), null);
    assert.deepEqual(await fx.actors.history(fx.provider("A")), [
      { requestId: call.request.requestId, units: "45", unitPrice: "100", fee: "4500", state: "VERIFYING" }
    ]);

    confirmRelease.resolve();
    const usage = await running;
    assert.deepEqual(usage, {
      requestId: call.request.requestId,
      units: "45",
      unitPrice: "100",
      fee: "4500",
      state: "ACCEPTED"
    });

    const latest = await fx.actors.latest(fx.provider("A"));
    assert.ok(latest);
    assert.deepEqual(latest.voucher, {
      user: fx.manifest.user.toLowerCase(),
      provider: fx.provider("A").toLowerCase(),
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "4500"
    });
    assert.equal(await fx.actors.latest(fx.provider("B")), null);
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
    assert.equal((await fx.actors.history(fx.provider("B"))).length, 0);

    assert.equal(fx.gateway.calls.reserve, 1);
    assert.equal(fx.gateway.calls.confirm, 1);
    assert.equal(fx.gateway.calls.lookup, 0);
    assert.equal(fx.gateway.calls.account, 1);
    assert.equal(fx.gateway.calls.refuse, 0);
    assert.equal(fx.gateway.calls.prepareClose, 0);

    // Same requestId is idempotent: no extra reserve, confirm or history row.
    const again = await fx.actors.invoke(call);
    assert.deepEqual(again, usage);
    assert.equal(fx.gateway.calls.reserve, 1);
    assert.equal(fx.gateway.calls.confirm, 1);
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.nonce, "1");
  } finally {
    await fx.cleanup();
  }
});

test("D SIGN：同一家连续累计，nonce 与累计额只按已签票递增", async () => {
  const fx = await createFixture();
  try {
    const first = fx.call("A", "45", "100", { limit: "6000" });
    assert.equal((await fx.actors.invoke(first)).state, "ACCEPTED");
    const second = fx.call("A", "5", "100", { limit: "1000" });
    assert.equal((await fx.actors.invoke(second)).state, "ACCEPTED");

    const latest = await fx.actors.latest(fx.provider("A"));
    assert.equal(latest?.voucher.nonce, "2");
    assert.equal(latest?.voucher.cumulativeAmount, "5000");
    const history = await fx.actors.history(fx.provider("A"));
    assert.deepEqual(
      history.map((item) => [item.requestId, item.fee, item.state]),
      [
        [first.request.requestId, "4500", "ACCEPTED"],
        [second.request.requestId, "500", "ACCEPTED"]
      ]
    );
  } finally {
    await fx.cleanup();
  }
});

test("D 两商家：A、B 各自从 nonce 1 累计且票夹互不覆盖", async () => {
  const fx = await createFixture();
  try {
    const a = fx.call("A", "45", "100", { limit: "6000" });
    const b = fx.call("B", "15", "100", { limit: "2000" });
    assert.equal((await fx.actors.invoke(a)).state, "ACCEPTED");
    assert.equal((await fx.actors.invoke(b)).state, "ACCEPTED");

    const latestA = await fx.actors.latest(fx.provider("A"));
    const latestB = await fx.actors.latest(fx.provider("B"));
    assert.equal(latestA?.voucher.nonce, "1");
    assert.equal(latestA?.voucher.cumulativeAmount, "4500");
    assert.equal(latestA?.voucher.provider, fx.provider("A").toLowerCase());
    assert.equal(latestB?.voucher.nonce, "1");
    assert.equal(latestB?.voucher.cumulativeAmount, "1500");
    assert.equal(latestB?.voucher.provider, fx.provider("B").toLowerCase());

    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
    assert.equal((await fx.actors.history(fx.provider("B"))).length, 1);

    // A second B call continues B's own progress and leaves A untouched.
    assert.equal((await fx.actors.invoke(fx.call("B", "1", "100", { limit: "500" }))).state, "ACCEPTED");
    assert.equal((await fx.actors.latest(fx.provider("B")))?.voucher.nonce, "2");
    assert.equal((await fx.actors.latest(fx.provider("B")))?.voucher.cumulativeAmount, "1600");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.nonce, "1");
  } finally {
    await fx.cleanup();
  }
});

test("D 幂等与冲突：重复同号不重签，改参数或换商家均 CONFLICT", async () => {
  const fx = await createFixture();
  try {
    const call = fx.call("A", "45", "100", { limit: "6000" });
    const accepted = await fx.actors.invoke(call);
    assert.equal(accepted.state, "ACCEPTED");
    assert.equal(fx.gateway.calls.reserve, 1);
    assert.equal(fx.gateway.calls.confirm, 1);

    const again = await fx.actors.invoke({ ...call, mode: "DROP_REPLY" });
    assert.deepEqual(again, accepted);
    assert.equal(fx.gateway.calls.reserve, 1);
    assert.equal(fx.gateway.calls.confirm, 1);

    const changedLimit = { ...call, request: { ...call.request, limit: "7000" } };
    await assert.rejects(
      fx.actors.invoke(changedLimit),
      (error: unknown) => error instanceof ActorError && error.code === "CONFLICT"
    );
    const otherProvider = {
      ...call,
      request: { ...call.request, provider: fx.provider("B") }
    };
    await assert.rejects(
      fx.actors.invoke(otherProvider),
      (error: unknown) => error instanceof ActorError && error.code === "CONFLICT"
    );

    assert.equal(fx.gateway.calls.reserve, 1);
    assert.equal(fx.gateway.calls.confirm, 1);
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
    assert.equal((await fx.actors.history(fx.provider("B"))).length, 0);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.nonce, "1");
  } finally {
    await fx.cleanup();
  }
});

test("D 上限：实际费用超限时不预留、不交付，并留下异常记录", async () => {
  const fx = await createFixture();
  try {
    const over = fx.call("A", "45", "100", { limit: "4499" });
    await assert.rejects(
      fx.actors.invoke(over),
      (error: unknown) => error instanceof ActorError && error.code === "OVER_LIMIT"
    );
    assert.deepEqual(await fx.actors.history(fx.provider("A")), []);
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
    assert.equal(fx.gateway.calls.reserve, 0);
    assert.equal(fx.gateway.calls.confirm, 0);
    const anomalyDb = new DatabaseSync(join(fx.dataDir, "A.sqlite"));
    try {
      const anomalies = anomalyDb
        .prepare("SELECT code FROM anomaly_log WHERE request_id = ?")
        .all(over.request.requestId) as Array<{ code: string }>;
      assert.deepEqual(anomalies.map((row) => row.code), ["OVER_LIMIT"]);
    } finally {
      anomalyDb.close();
    }

    // The exact limit is allowed.
    const atLimit = fx.call("A", "45", "100", { limit: "4500" });
    assert.equal((await fx.actors.invoke(atLimit)).state, "ACCEPTED");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");

    // A changed-parameter retry is a conflict, not a fresh over-limit decision.
    await assert.rejects(
      fx.actors.invoke({ ...atLimit, units: "46" }),
      (error: unknown) => error instanceof ActorError && error.code === "CONFLICT"
    );
  } finally {
    await fx.cleanup();
  }
});

test("D 预留失败：网关 NO_BUDGET 原样向上，不产生交付流水", async () => {
  const fx = await createFixture();
  try {
    const gateway = wrapGateway(fx.gateway, {
      reserve: async () => {
        throw new GatewayError("NO_BUDGET", "budget is exhausted");
      }
    });
    await fx.reopen(gateway);
    const call = fx.call("A", "45", "100", { limit: "6000" });
    await assert.rejects(
      fx.actors.invoke(call),
      (error: unknown) => error instanceof GatewayError && error.code === "NO_BUDGET"
    );
    assert.deepEqual(await fx.actors.history(fx.provider("A")), []);
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
    assert.equal(fx.gateway.calls.reserve, 0);
    assert.equal(fx.gateway.calls.confirm, 0);
  } finally {
    await fx.cleanup();
  }
});

test("D 并发同编号：两次 invoke 同时到达，只预留、签票、确认各一次", async () => {
  const fx = await createFixture();
  try {
    const reserveStarted = deferred();
    const reserveRelease = deferred();
    const gateway = wrapGateway(fx.gateway, {
      reserve: async (input) => {
        reserveStarted.resolve();
        await reserveRelease.promise;
        return fx.gateway.reserve(input);
      }
    });
    await fx.reopen(gateway);
    const call = fx.call("A", "45", "100", { limit: "6000" });

    const first = fx.actors.invoke(call);
    await reserveStarted.promise;
    const second = fx.actors.invoke(call);
    reserveRelease.resolve();
    const [one, two] = await Promise.all([first, second]);

    assert.equal(one.state, "ACCEPTED");
    assert.deepEqual(two, one);
    assert.equal(fx.gateway.calls.reserve, 1);
    assert.equal(fx.gateway.calls.confirm, 1);
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.nonce, "1");
  } finally {
    await fx.cleanup();
  }
});

test("D 预留失败期间另一家拒签，自动重试不能新占额", { timeout: 10000 }, async t => {
  const fx = await createFixture();
  t.after(() => fx.cleanup());
  const started = deferred();
  const release = deferred();
  const b = fx.call("B", "1", "5", { limit: "5" });
  let attempts = 0;
  await fx.reopen(wrapGateway(fx.gateway, {
    async reserve(request) {
      if (request.requestId === b.request.requestId && ++attempts === 1) {
        started.resolve();
        await release.promise;
        throw new GatewayError("RETRY");
      }
      return fx.gateway.reserve(request);
    },
    async refuse() { throw new GatewayError("RETRY"); }
  }));
  const running = fx.actors.invoke(b);
  await started.promise;
  const a = fx.call("A", "45", "100", { mode: "DECLINE" });
  try {
    await assert.rejects(fx.actors.invoke(a), { code: "UNVERIFIABLE" });
  } finally {
    release.resolve();
  }
  await assert.rejects(running, { code: "UNVERIFIABLE" });
  assert.equal(attempts, 1);
  await fx.reopen();
  await assert.rejects(fx.actors.invoke(b), { code: "UNVERIFIABLE" });
  assert.equal(fx.gateway.requests.has(b.request.requestId), false);
  assert.equal((await fx.actors.recover(a.request.requestId)).state, "ACCEPTED");
  assert.equal((await fx.actors.invoke(b)).state, "ACCEPTED");
});

test("D 正常等待 A 签名时 B 仍可预留和登记", { timeout: 10000 }, async t => {
  const fx = await createFixture();
  t.after(() => fx.cleanup());
  const started = deferred();
  const release = deferred();
  const original = fx.session.signTypedData.bind(fx.session);
  t.mock.method(fx.session, "signTypedData", async (...args: Parameters<typeof original>) => {
    started.resolve();
    await release.promise;
    return original(...args);
  }, { times: 1 });
  const a = fx.actors.invoke(fx.call("A", "45", "100"));
  await started.promise;
  try {
    assert.equal((await fx.actors.invoke(fx.call("B", "1", "5", { limit: "5" }))).state, "ACCEPTED");
  } finally {
    release.resolve();
    await a;
  }
  assert.equal(fx.gateway.calls.confirm, 2);
});

test("D 并发两商家：A、B 可同时停在 confirm，不会被全局串行锁卡住", { timeout: 20000 }, async () => {
  const fx = await createFixture();
  try {
    const arrived = { A: deferred(), B: deferred() };
    const gateway = wrapGateway(fx.gateway, {
      confirm: async (id, input) => {
        const reservation = fx.gateway.requests.get(id);
        assert.ok(reservation);
        if (reservation.provider === fx.provider("A").toLowerCase()) {
          arrived.A.resolve();
          await arrived.B.promise;
        } else {
          arrived.B.resolve();
          await arrived.A.promise;
        }
        return fx.gateway.confirm(id, input);
      }
    });
    await fx.reopen(gateway);
    const callA = fx.call("A", "45", "100", { limit: "6000" });
    const callB = fx.call("B", "15", "100", { limit: "1500" });
    const [usageA, usageB] = await Promise.all([
      fx.actors.invoke(callA),
      fx.actors.invoke(callB)
    ]);
    assert.equal(usageA.state, "ACCEPTED");
    assert.equal(usageB.state, "ACCEPTED");
    assert.equal(fx.gateway.calls.confirm, 2);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");
    assert.equal((await fx.actors.latest(fx.provider("B")))?.voucher.cumulativeAmount, "1500");
  } finally {
    await fx.cleanup();
  }
});
