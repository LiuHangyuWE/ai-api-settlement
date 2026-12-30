import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Signer } from "ethers";
import { GatewayError } from "../../protocol/http.ts";
import type { Call, Gateway } from "../../protocol/v1.ts";
import { ActorError, createActors, type ActorHandle } from "../index.ts";
import {
  createFixture,
  networkError,
  traceGateway,
  wrapGateway,
  type ActorFixture,
  type GatewayTrace
} from "./support.ts";

type SessionLike = Pick<Signer, "signTypedData">;

type SessionStats = {
  attempts: number;
  successes: number;
  failures: number;
};

type SessionCallbacks = {
  onAttempt?: (attempt: number) => void | Promise<void>;
  onSuccess?: (attempt: number) => void | Promise<void>;
  onFailure?: (attempt: number) => void | Promise<void>;
};

function resetStats(stats: SessionStats): void {
  stats.attempts = 0;
  stats.successes = 0;
  stats.failures = 0;
}

function instrumentSession(
  base: SessionLike,
  callbacks: SessionCallbacks = {}
): { session: SessionLike; stats: SessionStats } {
  const stats: SessionStats = { attempts: 0, successes: 0, failures: 0 };
  const original = base.signTypedData.bind(base);
  const session: SessionLike = {
    signTypedData: async (...args: Parameters<typeof original>) => {
      const attempt = ++stats.attempts;
      try {
        await callbacks.onAttempt?.(attempt);
        const signature = await original(...args);
        stats.successes += 1;
        await callbacks.onSuccess?.(attempt);
        return signature;
      } catch (error) {
        stats.failures += 1;
        await callbacks.onFailure?.(attempt);
        throw error;
      }
    }
  };
  return { session, stats };
}

function timeoutError(): Error {
  return Object.assign(new Error("session signer timed out"), {
    name: "TimeoutError",
    code: "ETIMEDOUT"
  });
}

function normalizedRequest(call: Call): Call["request"] {
  return {
    ...call.request,
    user: call.request.user.toLowerCase(),
    provider: call.request.provider.toLowerCase()
  };
}

async function reopenActors(
  fx: ActorFixture,
  options: { gateway?: Gateway; session?: SessionLike } = {}
): Promise<ActorHandle> {
  await fx.actors.close();
  fx.actors = await createActors({
    ...fx.depsFor(options.gateway ?? fx.gateway),
    session: options.session ?? fx.session
  });
  return fx.actors;
}

function providerDb<T>(fx: ActorFixture, key: "A" | "B", read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(fx.dataDir, `${key}.sqlite`));
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function usageRow(fx: ActorFixture, requestId: string, key: "A" | "B" = "A"): Record<string, unknown> {
  return providerDb(fx, key, (db) => {
    const row = db.prepare("SELECT * FROM usage_log WHERE request_id = ?").get(requestId) as
      | Record<string, unknown>
      | undefined;
    assert.ok(row, `missing usage row ${requestId}`);
    return row;
  });
}

function anomalyCodes(fx: ActorFixture, requestId: string, key: "A" | "B" = "A"): string[] {
  return providerDb(fx, key, (db) =>
    (
      db
        .prepare("SELECT code FROM anomaly_log WHERE request_id = ? ORDER BY id ASC")
        .all(requestId) as Array<{ code: string }>
    ).map((row) => row.code)
  );
}

function signingProgress(
  fx: ActorFixture,
  provider: string
): { last_nonce: string; cumulative_amount: string; pending_id: string | null } {
  const db = new DatabaseSync(join(fx.dataDir, "client.sqlite"));
  try {
    const row = db
      .prepare(
        `SELECT last_nonce, cumulative_amount, pending_id
         FROM signing_state WHERE user = ? AND epoch = ? AND provider = ?`
      )
      .get(fx.manifest.user.toLowerCase(), fx.epoch, provider.toLowerCase()) as
      | { last_nonce: string; cumulative_amount: string; pending_id: string | null }
      | undefined;
    assert.ok(row);
    return { ...row };
  } finally {
    db.close();
  }
}

test("D 复审1：冻结后旧 RESERVED 不触发首次交付或签票，已确认票仍可收妥", async () => {
  const fx = await createFixture();
  try {
    const first = fx.call("A", "45", "100", { limit: "6000" });
    assert.equal((await fx.actors.invoke(first)).state, "ACCEPTED");
    const oldTicket = await fx.actors.latest(fx.provider("A"));
    assert.equal(oldTicket?.voucher.cumulativeAmount, "4500");

    const second = fx.call("A", "5", "100", { limit: "1000" });
    assert.equal((await fx.gateway.reserve(normalizedRequest(second))).status, "RESERVED");
    fx.gateway.resetCalls();
    fx.gateway.setPhase("FROZEN", "FROZEN");

    const { session, stats } = instrumentSession(fx.session);
    await reopenActors(fx, { session });
    await assert.rejects(
      fx.actors.invoke(second),
      (error: unknown) => error instanceof ActorError && error.code === "UNVERIFIABLE"
    );

    assert.equal(fx.gateway.calls.reserve, 1);
    assert.equal(fx.gateway.calls.account, 1);
    assert.equal(fx.gateway.calls.confirm, 0);
    assert.equal(fx.gateway.calls.refuse, 0);
    assert.equal(fx.gateway.calls.lookup, 0);
    assert.equal(stats.attempts, 0);
    assert.equal(stats.successes, 0);
    assert.equal(fx.gateway.receipts.get(second.request.requestId)?.status, "RESERVED");
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
    assert.deepEqual(await fx.actors.latest(fx.provider("A")), oldTicket);
    assert.deepEqual(signingProgress(fx, fx.provider("A")), {
      last_nonce: "1",
      cumulative_amount: "4500",
      pending_id: null
    });
    assert.equal(providerDb(fx, "A", (db) =>
      (db.prepare("SELECT COUNT(*) AS count FROM usage_log").get() as { count: number }).count
    ), 1);

    // A gateway that cannot verify the account fails closed as well.
    fx.gateway.setPhase("ACTIVE", "OPEN");
    const unavailable = traceGateway(
      wrapGateway(fx.gateway, {
        account: async () => {
          throw new GatewayError("CHAIN_UNAVAILABLE", "account snapshot cannot be verified");
        }
      })
    );
    await reopenActors(fx, { session, gateway: unavailable.gateway });
    await assert.rejects(
      fx.actors.invoke(second),
      (error: unknown) => error instanceof ActorError && error.code === "UNVERIFIABLE"
    );
    assert.equal(unavailable.trace.attempts.reserve, 1);
    assert.equal(unavailable.trace.attempts.account, 1);
    assert.equal(unavailable.trace.attempts.confirm, 0);
    assert.equal(stats.attempts, 0);
    assert.deepEqual(await fx.actors.latest(fx.provider("A")), oldTicket);

    await reopenActors(fx, { session });
    assert.equal((await fx.actors.invoke(second)).state, "ACCEPTED");
    assert.equal(stats.successes, 1);
    assert.equal(fx.gateway.calls.confirm, 1);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "5000");
  } finally {
    await fx.cleanup();
  }
});

test("D 复审2：不确定预留后必须用完整参数重试 reserve，lookup 不证明参数匹配", async () => {
  const fx = await createFixture();
  try {
    const old = fx.call("A", "45", "100", { limit: "6000", requestId: "reused-id" });
    assert.equal((await fx.gateway.reserve(normalizedRequest(old))).status, "RESERVED");
    const wrong = { ...old, request: { ...old.request, limit: "7000" } };

    let failReserveOnce = true;
    const dangerous = wrapGateway(fx.gateway, {
      reserve: async (input) => {
        if (input.requestId === old.request.requestId && failReserveOnce) {
          failReserveOnce = false;
          throw new GatewayError("RETRY", "reserve reply interrupted");
        }
        return fx.gateway.reserve(input);
      }
    });
    const traced = traceGateway(dangerous);
    const { session, stats } = instrumentSession(fx.session);
    await reopenActors(fx, { gateway: traced.gateway, session });

    await assert.rejects(
      fx.actors.invoke(wrong),
      (error: unknown) => error instanceof GatewayError && error.code === "CONFLICT"
    );
    assert.equal(traced.trace.attempts.reserve, 2);
    assert.equal(traced.trace.attempts.lookup, 1);
    assert.equal(traced.trace.attempts.confirm, 0);
    assert.equal(traced.trace.attempts.account, 0);
    assert.equal(traced.trace.reserveInputs.length, 2);
    for (const input of traced.trace.reserveInputs) {
      assert.deepEqual(input, normalizedRequest(wrong));
    }
    assert.equal(stats.attempts, 0);
    assert.equal(fx.gateway.calls.confirm, 0);
    assert.equal(fx.gateway.requests.get(old.request.requestId)?.limit, "6000");
    assert.equal(fx.gateway.receipts.get(old.request.requestId)?.status, "RESERVED");
    assert.deepEqual(await fx.actors.history(fx.provider("A")), []);
    assert.equal(await fx.actors.latest(fx.provider("A")), null);

    // Even when lookup succeeds on every attempt, an unverified full reserve
    // is never accepted as a parameter match.
    const otherOld = fx.call("A", "45", "100", { limit: "6000", requestId: "always-retry-id" });
    assert.equal((await fx.gateway.reserve(normalizedRequest(otherOld))).status, "RESERVED");
    const alwaysAmbiguous = true;
    const ambiguous = traceGateway(
      wrapGateway(fx.gateway, {
        reserve: async (input) => {
          if (alwaysAmbiguous && input.requestId === otherOld.request.requestId) {
            throw new GatewayError("RETRY", "reserve reply unavailable");
          }
          return fx.gateway.reserve(input);
        }
      })
    );
    await reopenActors(fx, { gateway: ambiguous.gateway, session });
    const changedOther = {
      ...otherOld,
      request: { ...otherOld.request, limit: "7000" }
    };
    await assert.rejects(fx.actors.invoke(changedOther));
    assert.equal(ambiguous.trace.attempts.reserve, 3);
    assert.equal(ambiguous.trace.attempts.lookup, 3);
    assert.equal(ambiguous.trace.attempts.confirm, 0);
    assert.equal(ambiguous.trace.attempts.account, 0);
    for (const input of ambiguous.trace.reserveInputs) {
      assert.deepEqual(input, normalizedRequest(changedOther));
    }
    assert.equal(fx.gateway.requests.get(otherOld.request.requestId)?.limit, "6000");
    assert.equal(stats.attempts, 0);
    assert.deepEqual(await fx.actors.history(fx.provider("A")), []);
  } finally {
    await fx.cleanup();
  }
});

test("D 复审3：签名超时保留 TIMEOUT 分类，先暂停新单，恢复只补签和登记一次", async () => {
  const fx = await createFixture();
  try {
    const first = fx.call("A", "45", "100", { limit: "6000" });
    assert.equal((await fx.actors.invoke(first)).state, "ACCEPTED");
    const oldTicket = await fx.actors.latest(fx.provider("A"));
    assert.ok(oldTicket);
    const second = fx.call("A", "5", "100", { limit: "1000" });

    const traced = traceGateway(fx.gateway);
    const { session, stats } = instrumentSession(fx.session, {
      onAttempt: (attempt) => {
        traced.trace.events.push("sign:attempt");
        if (attempt === 1) {
          traced.trace.events.push("sign:timeout");
          throw timeoutError();
        }
      },
      onSuccess: () => {
        traced.trace.events.push("sign:success");
      }
    });
    await reopenActors(fx, { gateway: traced.gateway, session });

    const timedOut = await fx.actors.invoke(second);
    assert.equal(timedOut.state, "UNSIGNED");
    assert.equal(traced.trace.attempts.reserve, 1);
    assert.equal(traced.trace.attempts.account, 1);
    assert.equal(traced.trace.attempts.confirm, 0);
    assert.equal(traced.trace.attempts.refuse, 1);
    assert.deepEqual(traced.trace.refuseInputs, [
      { requestId: second.request.requestId, reason: "TIMEOUT" }
    ]);
    assert.deepEqual(stats, { attempts: 1, successes: 0, failures: 1 });
    assert.deepEqual(traced.trace.events, [
      "reserve",
      "account",
      "sign:attempt",
      "sign:timeout",
      "refuse:TIMEOUT"
    ]);
    assert.equal(fx.gateway.receipts.get(second.request.requestId)?.status, "AWAITING_SIGNATURE");
    assert.equal(fx.gateway.gate, "PAUSED");
    assert.equal(providerDb(fx, "A", (db) =>
      (db.prepare("SELECT COUNT(*) AS count FROM usage_log WHERE request_id = ?")
        .get(second.request.requestId) as { count: number }).count
    ), 1);
    assert.deepEqual(await fx.actors.latest(fx.provider("A")), oldTicket);
    assert.deepEqual(signingProgress(fx, fx.provider("A")), {
      last_nonce: "1",
      cumulative_amount: "4500",
      pending_id: null
    });
    assert.deepEqual(
      (await fx.actors.history(fx.provider("A"))).map((row) => [row.requestId, row.state]),
      [
        [first.request.requestId, "ACCEPTED"],
        [second.request.requestId, "UNSIGNED"]
      ]
    );

    traced.trace.events.length = 0;
    const blocked = fx.call("B", "1", "100", { limit: "100" });
    await assert.rejects(
      fx.actors.invoke(blocked),
      (error: unknown) => error instanceof GatewayError && error.code === "NOT_OPEN"
    );
    assert.deepEqual(traced.trace.events, ["reserve"]);
    assert.equal(traced.trace.attempts.confirm, 0);
    assert.deepEqual(stats, { attempts: 1, successes: 0, failures: 1 });
    assert.deepEqual(await fx.actors.history(fx.provider("B")), []);

    traced.trace.events.length = 0;
    const recovered = await fx.actors.recover(second.request.requestId);
    assert.equal(recovered.state, "ACCEPTED");
    assert.deepEqual(traced.trace.events, [
      "lookup",
      "account",
      "sign:attempt",
      "sign:success",
      "confirm"
    ]);
    assert.deepEqual(stats, { attempts: 2, successes: 1, failures: 1 });
    assert.equal(traced.trace.attempts.refuse, 1);
    assert.equal(traced.trace.attempts.confirm, 1);
    assert.equal(traced.trace.attempts.lookup, 1);
    const latest = await fx.actors.latest(fx.provider("A"));
    assert.equal(latest?.voucher.nonce, "2");
    assert.equal(latest?.voucher.cumulativeAmount, "5000");
    assert.equal(fx.gateway.gate, "OPEN");
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 2);
  } finally {
    await fx.cleanup();
  }
});

test("D 复审3：TIMEOUT 通知中断后跨重开保留原因，先补通知再补签一次", async () => {
  const fx = await createFixture();
  try {
    const call = fx.call("A", "45", "100", { limit: "6000" });
    const otherOrder = fx.call("B", "1", "100", { limit: "100" });
    let refuseFails = true;
    const fault = wrapGateway(fx.gateway, {
      refuse: async (id, input) => {
        if (refuseFails) {
          refuseFails = false;
          throw networkError("timeout refusal reply lost before commit");
        }
        return fx.gateway.refuse(id, input);
      }
    });
    const traced = traceGateway(fault);
    const pausedAtSign: string[] = [];
    const { session, stats } = instrumentSession(fx.session, {
      onAttempt: async (attempt) => {
        traced.trace.events.push("sign:attempt");
        if (attempt === 1) {
          traced.trace.events.push("sign:timeout");
          throw timeoutError();
        }
        assert.equal(fx.gateway.gate, "PAUSED");
        await assert.rejects(
          fx.gateway.reserve(normalizedRequest(otherOrder)),
          (error: unknown) => error instanceof GatewayError && error.code === "NOT_OPEN"
        );
        pausedAtSign.push(fx.gateway.gate);
      },
      onSuccess: () => {
        traced.trace.events.push("sign:success");
      }
    });
    await reopenActors(fx, { gateway: traced.gateway, session });

    await assert.rejects(
      fx.actors.invoke(call),
      (error: unknown) => error instanceof ActorError && error.code === "UNVERIFIABLE"
    );
    assert.deepEqual(traced.trace.events, [
      "reserve",
      "account",
      "sign:attempt",
      "sign:timeout",
      "refuse:TIMEOUT"
    ]);
    assert.deepEqual(stats, { attempts: 1, successes: 0, failures: 1 });
    assert.equal(traced.trace.attempts.confirm, 0);
    assert.equal(fx.gateway.receipts.get(call.request.requestId)?.status, "RESERVED");
    assert.equal(fx.gateway.gate, "OPEN");
    const pendingNotice = usageRow(fx, call.request.requestId);
    assert.equal(pendingNotice.state, "UNSIGNED");
    assert.equal(pendingNotice.stage, "REFUSING");
    assert.equal(pendingNotice.notice_reason, "TIMEOUT");
    assert.equal(await fx.actors.latest(fx.provider("A")), null);

    // The notice intent and its reason survive a restart before the application
    // ever reaches the gateway's refuse endpoint.
    await reopenActors(fx, { gateway: traced.gateway, session });
    traced.trace.events.length = 0;
    const recovered = await fx.actors.recover(call.request.requestId);
    assert.equal(recovered.state, "ACCEPTED");
    assert.deepEqual(traced.trace.events, [
      "lookup",
      "refuse:TIMEOUT",
      "account",
      "sign:attempt",
      "sign:success",
      "confirm"
    ]);
    assert.deepEqual(pausedAtSign, ["PAUSED"]);
    assert.deepEqual(stats, { attempts: 2, successes: 1, failures: 1 });
    assert.deepEqual(traced.trace.refuseInputs.map((entry) => entry.reason), [
      "TIMEOUT",
      "TIMEOUT"
    ]);
    assert.equal(traced.trace.attempts.confirm, 1);
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
    assert.equal((await fx.actors.history(fx.provider("A")))[0].state, "ACCEPTED");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");
    assert.equal(fx.gateway.gate, "OPEN");
  } finally {
    await fx.cleanup();
  }
});

test("D 复审4：DECLINE 首条插入即 REFUSING，不依赖第二次更新", async () => {
  const fx = await createFixture();
  try {
    providerDb(fx, "A", (db) => {
      db.exec(`
        CREATE TRIGGER interrupt_refusing
        BEFORE UPDATE OF stage ON usage_log
        WHEN NEW.stage = 'REFUSING'
        BEGIN
          SELECT RAISE(ABORT, 'interrupted');
        END
      `);
    });
    const traced = traceGateway(
      wrapGateway(fx.gateway, {
        refuse: async () => {
          throw networkError("refuse reply lost before commit");
        }
      })
    );
    await reopenActors(fx, { gateway: traced.gateway });

    const call = fx.call("A", "5", "100", { limit: "1000", mode: "DECLINE" });
    await assert.rejects(
      fx.actors.invoke(call),
      (error: unknown) => error instanceof ActorError && error.code === "UNVERIFIABLE"
    );
    assert.deepEqual(traced.trace.events, ["reserve", "account", "refuse:DECLINED"]);
    assert.equal(traced.trace.attempts.confirm, 0);
    assert.equal(fx.gateway.calls.refuse, 0);
    assert.equal(fx.gateway.receipts.get(call.request.requestId)?.status, "RESERVED");

    const row = usageRow(fx, call.request.requestId);
    assert.equal(row.state, "UNSIGNED");
    assert.equal(row.stage, "REFUSING");
    assert.equal(row.notice_reason, "DECLINED");
    assert.equal(row.error_code, null);
    assert.deepEqual(await fx.actors.history(fx.provider("A")), [
      {
        requestId: call.request.requestId,
        units: "5",
        unitPrice: "100",
        fee: "500",
        state: "UNSIGNED"
      }
    ]);
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
  } finally {
    await fx.cleanup();
  }
});

test("D 复审4：旧 DECLINE + DELIVERED 残留必须先核对/补发拒签通知，再允许补签", async () => {
  const fx = await createFixture();
  try {
    const first = fx.call("A", "45", "100", { limit: "6000" });
    assert.equal((await fx.actors.invoke(first)).state, "ACCEPTED");
    const oldTicket = await fx.actors.latest(fx.provider("A"));
    assert.equal(oldTicket?.voucher.cumulativeAmount, "4500");

    let failFirstRefusal = true;
    const interrupted = wrapGateway(fx.gateway, {
      refuse: async (id, input) => {
        if (failFirstRefusal) {
          failFirstRefusal = false;
          throw networkError("refusal interrupted");
        }
        return fx.gateway.refuse(id, input);
      }
    });
    await reopenActors(fx, { gateway: interrupted });
    const second = fx.call("A", "5", "100", { limit: "1000", mode: "DECLINE" });
    await assert.rejects(
      fx.actors.invoke(second),
      (error: unknown) => error instanceof ActorError && error.code === "UNVERIFIABLE"
    );
    assert.equal(fx.gateway.receipts.get(second.request.requestId)?.status, "RESERVED");
    await fx.actors.close();

    // Recreate the old on-disk residue: delivery committed, refusal intent not
    // durable, and the gateway still holding only RESERVED.
    providerDb(fx, "A", (db) => {
      db.prepare(
        `UPDATE usage_log
         SET state = 'VERIFYING', stage = 'DELIVERED', notice_reason = NULL, error_code = NULL
         WHERE request_id = ?`
      ).run(second.request.requestId);
    });

    let failRecoveryRefusal = true;
    const recoveryFault = wrapGateway(fx.gateway, {
      refuse: async (id, input) => {
        if (failRecoveryRefusal) {
          failRecoveryRefusal = false;
          throw networkError("refusal reply lost");
        }
        return fx.gateway.refuse(id, input);
      }
    });
    const traced = traceGateway(recoveryFault);
    const { session, stats } = instrumentSession(fx.session, {
      onAttempt: () => {
        traced.trace.events.push("sign:attempt");
      },
      onSuccess: () => {
        traced.trace.events.push("sign:success");
      }
    });
    await reopenActors(fx, { gateway: traced.gateway, session });

    const blockedRecovery = await fx.actors.recover(second.request.requestId);
    assert.equal(blockedRecovery.state, "UNSIGNED");
    assert.deepEqual(traced.trace.events, ["lookup", "refuse:DECLINED"]);
    assert.equal(traced.trace.attempts.confirm, 0);
    assert.equal(stats.attempts, 0);
    assert.equal(stats.successes, 0);
    assert.deepEqual(await fx.actors.latest(fx.provider("A")), oldTicket);
    assert.equal(fx.gateway.receipts.get(second.request.requestId)?.status, "RESERVED");
    const pendingRow = usageRow(fx, second.request.requestId);
    assert.equal(pendingRow.stage, "REFUSING");
    assert.equal(pendingRow.notice_reason, "DECLINED");
    assert.equal(pendingRow.state, "UNSIGNED");

    traced.trace.events.length = 0;
    const recovered = await fx.actors.recover(second.request.requestId);
    assert.equal(recovered.state, "ACCEPTED");
    assert.deepEqual(traced.trace.events, [
      "lookup",
      "refuse:DECLINED",
      "account",
      "sign:attempt",
      "sign:success",
      "confirm"
    ]);
    assert.deepEqual(stats, { attempts: 1, successes: 1, failures: 0 });
    assert.equal(traced.trace.attempts.confirm, 1);
    assert.equal(traced.trace.attempts.lookup, 2);
    assert.equal(traced.trace.attempts.refuse, 2);
    assert.deepEqual(traced.trace.refuseInputs.map((entry) => entry.reason), [
      "DECLINED",
      "DECLINED"
    ]);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.nonce, "2");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "5000");
    assert.deepEqual(
      (await fx.actors.history(fx.provider("A"))).map((row) => [row.requestId, row.state]),
      [
        [first.request.requestId, "ACCEPTED"],
        [second.request.requestId, "ACCEPTED"]
      ]
    );
    assert.equal(fx.gateway.receipts.get(second.request.requestId)?.status, "CONFIRMED");
  } finally {
    await fx.cleanup();
  }
});

test("D 复审5：恢复签票前重算费用，篡改 fee 不签票不登记并保留旧票", async () => {
  const fx = await createFixture();
  try {
    const { session, stats } = instrumentSession(fx.session);
    await reopenActors(fx, { session });
    const first = fx.call("A", "45", "100", { limit: "6000" });
    assert.equal((await fx.actors.invoke(first)).state, "ACCEPTED");
    const oldTicket = await fx.actors.latest(fx.provider("A"));
    assert.equal(oldTicket?.voucher.cumulativeAmount, "4500");
    const second = fx.call("A", "45", "100", { limit: "6000", mode: "DECLINE" });
    assert.equal((await fx.actors.invoke(second)).state, "UNSIGNED");
    assert.deepEqual(stats, { attempts: 1, successes: 1, failures: 0 });
    assert.equal(fx.gateway.calls.confirm, 1);
    const beforeConfirmAttempts = fx.gateway.calls.confirm;
    await fx.actors.close();

    providerDb(fx, "A", (db) => {
      db.prepare("UPDATE usage_log SET fee = '5000' WHERE request_id = ?").run(
        second.request.requestId
      );
    });
    const traced = traceGateway(fx.gateway);
    await reopenActors(fx, { gateway: traced.gateway, session });

    await assert.rejects(
      fx.actors.recover(second.request.requestId),
      (error: unknown) => error instanceof ActorError && error.code === "INTEGRITY"
    );
    assert.deepEqual(stats, { attempts: 1, successes: 1, failures: 0 });
    assert.deepEqual(traced.trace.events, []);
    assert.equal(traced.trace.attempts.confirm, 0);
    assert.equal(traced.trace.attempts.account, 0);
    assert.equal(fx.gateway.calls.confirm, beforeConfirmAttempts);
    assert.deepEqual(await fx.actors.latest(fx.provider("A")), oldTicket);
    assert.equal((await fx.actors.history(fx.provider("A")))[1].state, "UNSIGNED");
    assert.deepEqual(signingProgress(fx, fx.provider("A")), {
      last_nonce: "1",
      cumulative_amount: "4500",
      pending_id: null
    });

    const damaged = usageRow(fx, second.request.requestId);
    assert.equal(damaged.state, "UNSIGNED");
    assert.equal(damaged.stage, "ANOMALY");
    assert.equal(damaged.error_code, "INVALID_DELIVERY_EVIDENCE");
    assert.equal(damaged.notice_reason, null);
    assert.deepEqual(anomalyCodes(fx, second.request.requestId), [
      "INVALID_DELIVERY_EVIDENCE"
    ]);
    assert.equal(fx.gateway.receipts.get(second.request.requestId)?.status, "AWAITING_SIGNATURE");

    await assert.rejects(
      fx.actors.recover(second.request.requestId),
      (error: unknown) => error instanceof ActorError && error.code === "ANOMALY"
    );
    assert.deepEqual(traced.trace.events, []);
    assert.deepEqual(stats, { attempts: 1, successes: 1, failures: 0 });
  } finally {
    await fx.cleanup();
  }
});

test("D 复审5：非正用量、越限费用和首次交付记录不一致都阻止恢复", async () => {
  const variants: Array<{
    name: string;
    mutate: (db: DatabaseSync, requestId: string) => void;
  }> = [
    {
      name: "units zero",
      mutate: (db, requestId) => {
        db.prepare("UPDATE usage_log SET units = '0' WHERE request_id = ?").run(requestId);
      }
    },
    {
      name: "limit below recomputed fee",
      mutate: (db, requestId) => {
        const row = db
          .prepare("SELECT result_json FROM usage_log WHERE request_id = ?")
          .get(requestId) as { result_json: string };
        const parsed = JSON.parse(row.result_json) as Record<string, unknown>;
        parsed.limit = "4000";
        db.prepare(
          "UPDATE usage_log SET limit_amount = '4000', result_json = ? WHERE request_id = ?"
        ).run(JSON.stringify(parsed), requestId);
      }
    },
    {
      name: "first-delivery record disagrees",
      mutate: (db, requestId) => {
        const row = db
          .prepare("SELECT result_json FROM usage_log WHERE request_id = ?")
          .get(requestId) as { result_json: string };
        const parsed = JSON.parse(row.result_json) as Record<string, unknown>;
        parsed.fee = "4499";
        db.prepare("UPDATE usage_log SET result_json = ? WHERE request_id = ?").run(
          JSON.stringify(parsed),
          requestId
        );
      }
    }
  ];

  for (const variant of variants) {
    const fx = await createFixture();
    try {
      const { session, stats } = instrumentSession(fx.session);
      await reopenActors(fx, { session });
      const call = fx.call("A", "45", "100", { limit: "6000", mode: "DECLINE" });
      assert.equal((await fx.actors.invoke(call)).state, "UNSIGNED", variant.name);
      await fx.actors.close();
      providerDb(fx, "A", (db) => variant.mutate(db, call.request.requestId));
      const traced = traceGateway(fx.gateway);
      await reopenActors(fx, { gateway: traced.gateway, session });

      await assert.rejects(
        fx.actors.recover(call.request.requestId),
        (error: unknown) => error instanceof ActorError && error.code === "INTEGRITY",
        variant.name
      );
      assert.equal(stats.attempts, 0, variant.name);
      assert.equal(stats.successes, 0, variant.name);
      assert.deepEqual(traced.trace.events, [], variant.name);
      assert.equal(await fx.actors.latest(fx.provider("A")), null, variant.name);
      assert.equal((await fx.actors.history(fx.provider("A")))[0].state, "UNSIGNED", variant.name);
      assert.equal(usageRow(fx, call.request.requestId).stage, "ANOMALY", variant.name);
    } finally {
      await fx.cleanup();
    }
  }
});

test("D 复审6：DROP_REPLY 丢弃成功响应正文，只在恢复查询核对本地摘要", async () => {
  const fx = await createFixture();
  try {
    const first = fx.call("A", "45", "100", { limit: "6000" });
    assert.equal((await fx.actors.invoke(first)).state, "ACCEPTED");
    const oldTicket = await fx.actors.latest(fx.provider("A"));
    assert.equal(oldTicket?.voucher.cumulativeAmount, "4500");

    let corruptConfirmation = false;
    const corrupt = wrapGateway(fx.gateway, {
      confirm: async (id, input) => {
        const receipt = await fx.gateway.confirm(id, input);
        if (corruptConfirmation && receipt.status === "CONFIRMED") {
          return { ...receipt, digest: `0x${"ab".repeat(32)}` };
        }
        return receipt;
      }
    });
    const traced = traceGateway(corrupt);
    await reopenActors(fx, { gateway: traced.gateway });

    const second = fx.call("A", "5", "100", { limit: "1000", mode: "DROP_REPLY" });
    corruptConfirmation = true;
    const dropped = await fx.actors.invoke(second);
    assert.equal(dropped.state, "VERIFYING");
    assert.deepEqual(traced.trace.events, ["reserve", "account", "confirm"]);
    assert.equal(traced.trace.attempts.confirm, 1);
    assert.equal(traced.trace.attempts.lookup, 0);
    assert.equal(fx.gateway.calls.confirm, 2);
    assert.equal(fx.gateway.receipts.get(second.request.requestId)?.status, "CONFIRMED");
    assert.notEqual(
      fx.gateway.receipts.get(second.request.requestId)?.digest,
      `0x${"ab".repeat(32)}`
    );
    assert.deepEqual(await fx.actors.latest(fx.provider("A")), oldTicket);
    assert.equal(usageRow(fx, second.request.requestId).stage, "TICKETED");
    assert.equal(usageRow(fx, second.request.requestId).state, "VERIFYING");
    assert.deepEqual(anomalyCodes(fx, second.request.requestId), []);
    const pendingSlot = providerDb(fx, "A", (db) => {
      const row = db
        .prepare(
          `SELECT accepted_id, pending_id
           FROM ticket_slot WHERE user = ? AND epoch = ? AND provider = ?`
        )
        .get(fx.manifest.user.toLowerCase(), fx.epoch, fx.provider("A").toLowerCase()) as
        | { accepted_id: string | null; pending_id: string | null }
        | undefined;
      assert.ok(row);
      return { accepted_id: row.accepted_id, pending_id: row.pending_id };
    });
    assert.deepEqual(pendingSlot, {
      accepted_id: first.request.requestId,
      pending_id: second.request.requestId
    });

    traced.trace.events.length = 0;
    corruptConfirmation = false;
    const recovered = await fx.actors.recover(second.request.requestId);
    assert.equal(recovered.state, "ACCEPTED");
    assert.deepEqual(traced.trace.events, ["lookup"]);
    assert.equal(traced.trace.attempts.confirm, 1);
    assert.equal(traced.trace.attempts.lookup, 1);
    assert.equal(fx.gateway.calls.confirm, 2);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.nonce, "2");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "5000");

    // Normal SIGN and recovery lookups still reject a bad digest immediately.
    traced.trace.events.length = 0;
    corruptConfirmation = true;
    const third = fx.call("A", "1", "100", { limit: "1000" });
    await assert.rejects(
      fx.actors.invoke(third),
      (error: unknown) => error instanceof ActorError && error.code === "INTEGRITY"
    );
    assert.deepEqual(traced.trace.events, ["reserve", "account", "confirm"]);
    assert.equal(traced.trace.attempts.confirm, 2);
    assert.equal(fx.gateway.calls.confirm, 3);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "5000");
    assert.equal((await fx.actors.history(fx.provider("A")))[2].state, "VERIFYING");
    assert.equal(usageRow(fx, third.request.requestId).stage, "ANOMALY");
    assert.deepEqual(anomalyCodes(fx, third.request.requestId), ["DIGEST_MISMATCH"]);
  } finally {
    await fx.cleanup();
  }
});

test("D 边界：OVER_LIMIT 记住原参数，同号重开仍幂等，改参数只能换号", async () => {
  const fx = await createFixture();
  try {
    const { session, stats } = instrumentSession(fx.session);
    const traced = traceGateway(fx.gateway);
    await reopenActors(fx, { gateway: traced.gateway, session });
    const over = fx.call("A", "45", "100", {
      limit: "4499",
      requestId: "over-limit-id"
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(
        fx.actors.invoke(over),
        (error: unknown) => error instanceof ActorError && error.code === "OVER_LIMIT"
      );
    }
    // Only the first over-limit invocation checks whether E already reserved the id.
    assert.deepEqual(traced.trace.events, ["lookup"]);
    assert.equal(traced.trace.attempts.reserve, 0);
    traced.trace.events.length = 0;
    assert.deepEqual(stats, { attempts: 0, successes: 0, failures: 0 });
    assert.deepEqual(await fx.actors.history(fx.provider("A")), []);
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
    assert.deepEqual(anomalyCodes(fx, over.request.requestId), ["OVER_LIMIT"]);
    const decision = providerDb(fx, "A", (db) =>
      db
        .prepare(
          `SELECT limit_amount, units, unit_price, fee, outcome
           FROM request_decision WHERE request_id = ?`
        )
        .get(over.request.requestId) as Record<string, unknown> | undefined
    );
    assert.ok(decision);
    assert.deepEqual(
      { ...decision },
      {
        limit_amount: "4499",
        units: "45",
        unit_price: "100",
        fee: "4500",
        outcome: "OVER_LIMIT"
      }
    );

    const changedLimit = { ...over, request: { ...over.request, limit: "4500" } };
    for (const retry of [changedLimit, { ...over, units: "46" }, { ...over, unitPrice: "101" }]) {
      await assert.rejects(
        fx.actors.invoke(retry),
        (error: unknown) => error instanceof ActorError && error.code === "CONFLICT"
      );
    }
    assert.deepEqual(traced.trace.events, []);
    assert.equal(anomalyCodes(fx, over.request.requestId).length, 1);

    await reopenActors(fx, { gateway: traced.gateway, session });
    await assert.rejects(
      fx.actors.invoke(changedLimit),
      (error: unknown) => error instanceof ActorError && error.code === "CONFLICT"
    );
    await assert.rejects(
      fx.actors.invoke(over),
      (error: unknown) => error instanceof ActorError && error.code === "OVER_LIMIT"
    );
    assert.deepEqual(traced.trace.events, []);
    assert.deepEqual(stats, { attempts: 0, successes: 0, failures: 0 });
    assert.deepEqual(anomalyCodes(fx, over.request.requestId), ["OVER_LIMIT"]);

    const fresh = fx.call("A", "45", "100", {
      limit: "4500",
      requestId: "new-limit-id"
    });
    assert.equal((await fx.actors.invoke(fresh)).state, "ACCEPTED");
    assert.deepEqual(traced.trace.events, ["reserve", "account", "confirm"]);
    assert.deepEqual(stats, { attempts: 1, successes: 1, failures: 0 });
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");
  } finally {
    await fx.cleanup();
  }
});

test("D 存储：usage_log.request_id 显式 NOT NULL，异常时间戳为十进制秒", async () => {
  const fx = await createFixture();
  try {
    const call = fx.call("A", "45", "100", { limit: "4499" });
    await assert.rejects(
      fx.actors.invoke(call),
      (error: unknown) => error instanceof ActorError && error.code === "OVER_LIMIT"
    );
    providerDb(fx, "A", (db) => {
      const columns = db.prepare("PRAGMA table_info(usage_log)").all() as Array<{
        name: string;
        notnull: number;
      }>;
      const requestId = columns.find((column) => column.name === "request_id");
      assert.ok(requestId);
      assert.equal(Number(requestId.notnull), 1);

      const before = db.prepare("SELECT COUNT(*) AS count FROM usage_log").get() as {
        count: number;
      };
      assert.throws(
        () =>
          db
            .prepare(
              `INSERT INTO usage_log
                (request_id, user, epoch, provider, limit_amount, units, unit_price, fee,
                 result_json, state, stage, mode, error_code, notice_reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              null,
              fx.manifest.user.toLowerCase(),
              fx.epoch,
              fx.provider("A").toLowerCase(),
              "1000",
              "1",
              "100",
              "100",
              "{}",
              "VERIFYING",
              "DELIVERED",
              "SIGN",
              null,
              null
            ),
        /NOT NULL constraint failed/is
      );
      const after = db.prepare("SELECT COUNT(*) AS count FROM usage_log").get() as {
        count: number;
      };
      assert.equal(Number(after.count), Number(before.count));

      const timestamp = db
        .prepare("SELECT created_at FROM anomaly_log WHERE request_id = ?")
        .get(call.request.requestId) as { created_at: string };
      assert.match(timestamp.created_at, /^(0|[1-9][0-9]*)$/);
      const seconds = Number(timestamp.created_at);
      assert.ok(seconds > 0);
      assert.ok(Math.abs(seconds - Date.now() / 1000) < 120);
    });
  } finally {
    await fx.cleanup();
  }
});

const LEGACY_PROVIDER_SCHEMA = `
CREATE TABLE deployment (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  run_id TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  vault TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  user TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_a TEXT NOT NULL,
  provider_b TEXT NOT NULL
);
CREATE TABLE usage_log (
  request_id TEXT PRIMARY KEY,
  user TEXT NOT NULL,
  epoch TEXT NOT NULL,
  provider TEXT NOT NULL,
  limit_amount TEXT NOT NULL,
  units TEXT NOT NULL,
  unit_price TEXT NOT NULL,
  fee TEXT NOT NULL,
  result_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('UNSIGNED', 'VERIFYING', 'ACCEPTED')),
  stage TEXT NOT NULL CHECK (stage IN (
    'DELIVERED', 'REFUSING', 'UNSIGNED', 'TICKETED', 'ACCEPTED', 'EXPIRED', 'ANOMALY'
  )),
  mode TEXT NOT NULL CHECK (mode IN ('SIGN', 'DECLINE', 'DROP_REPLY')),
  error_code TEXT
);
CREATE INDEX usage_pair_idx ON usage_log (user, epoch, provider);
CREATE TABLE ticket_slot (
  user TEXT NOT NULL,
  epoch TEXT NOT NULL,
  provider TEXT NOT NULL,
  accepted_id TEXT,
  accepted_ticket_json TEXT,
  accepted_digest TEXT,
  pending_id TEXT,
  pending_ticket_json TEXT,
  pending_digest TEXT,
  PRIMARY KEY (user, epoch, provider),
  CHECK (
    (accepted_id IS NULL AND accepted_ticket_json IS NULL AND accepted_digest IS NULL) OR
    (accepted_id IS NOT NULL AND accepted_ticket_json IS NOT NULL AND accepted_digest IS NOT NULL)
  ),
  CHECK (
    (pending_id IS NULL AND pending_ticket_json IS NULL AND pending_digest IS NULL) OR
    (pending_id IS NOT NULL AND pending_ticket_json IS NOT NULL AND pending_digest IS NOT NULL)
  ),
  FOREIGN KEY (accepted_id) REFERENCES usage_log(request_id),
  FOREIGN KEY (pending_id) REFERENCES usage_log(request_id)
);
CREATE TABLE anomaly_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT,
  provider TEXT NOT NULL,
  code TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

test("D 存储迁移：旧 v1 库补 NOT NULL、通知原因、限额证据并转换时间戳", async () => {
  const fx = await createFixture();
  try {
    await fx.actors.close();
    const iso = "2026-12-25T12:34:56.789Z";
    const expectedSeconds = Math.floor(Date.parse(iso) / 1000).toString();
    const user = fx.manifest.user.toLowerCase();
    const provider = fx.provider("A").toLowerCase();
    const resultWithoutLimit = (requestId: string) =>
      JSON.stringify({
        requestId,
        provider,
        units: "45",
        unitPrice: "100",
        fee: "4500"
      });
    const oldDb = new DatabaseSync(join(fx.dataDir, "A.sqlite"));
    try {
      oldDb.exec("PRAGMA foreign_keys = OFF");
      oldDb.exec(`
        DROP TABLE IF EXISTS ticket_slot;
        DROP TABLE IF EXISTS usage_log;
        DROP TABLE IF EXISTS anomaly_log;
        DROP TABLE IF EXISTS request_decision;
        DROP TABLE IF EXISTS store_meta;
        DROP TABLE IF EXISTS deployment;
      `);
      oldDb.exec(LEGACY_PROVIDER_SCHEMA);
      oldDb
        .prepare(
          `INSERT INTO deployment
            (id, run_id, chain_id, vault, schema_version, user, provider, provider_a, provider_b)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          fx.manifest.runId,
          fx.manifest.chainId,
          fx.manifest.vault.toLowerCase(),
          1,
          user,
          provider,
          fx.manifest.providerA.toLowerCase(),
          fx.manifest.providerB.toLowerCase()
        );
      const insertUsage = oldDb.prepare(
        `INSERT INTO usage_log
          (request_id, user, epoch, provider, limit_amount, units, unit_price, fee,
           result_json, state, stage, mode, error_code)
         VALUES (?, ?, ?, ?, '6000', '45', '100', '4500', ?, ?, ?, ?, NULL)`
      );
      insertUsage.run(
        "legacy-delivered",
        user,
        fx.epoch,
        provider,
        resultWithoutLimit("legacy-delivered"),
        "VERIFYING",
        "DELIVERED",
        "SIGN"
      );
      insertUsage.run(
        "legacy-refusing",
        user,
        fx.epoch,
        provider,
        resultWithoutLimit("legacy-refusing"),
        "UNSIGNED",
        "REFUSING",
        "DECLINE"
      );
      oldDb
        .prepare(
          `INSERT INTO anomaly_log (request_id, provider, code, detail_json, created_at)
           VALUES ('legacy-delivered', ?, 'LEGACY', '{}', ?)`
        )
        .run(provider, iso);
    } finally {
      oldDb.close();
    }

    await reopenActors(fx);
    providerDb(fx, "A", (db) => {
      const columns = db.prepare("PRAGMA table_info(usage_log)").all() as Array<{
        name: string;
        notnull: number;
      }>;
      assert.equal(
        Number(columns.find((column) => column.name === "request_id")?.notnull),
        1
      );
      assert.ok(columns.some((column) => column.name === "notice_reason"));
      assert.equal(
        (db.prepare("SELECT COUNT(*) AS count FROM usage_log").get() as { count: number }).count,
        2
      );
      const tables = (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      assert.ok(tables.includes("request_decision"));
      assert.ok(tables.includes("store_meta"));
      assert.equal(
        (
          db
            .prepare("SELECT value FROM store_meta WHERE key = 'storage_revision'")
            .get() as { value: string }
        ).value,
        "3"
      );
      const delivered = db
        .prepare("SELECT result_json, notice_reason FROM usage_log WHERE request_id = ?")
        .get("legacy-delivered") as { result_json: string; notice_reason: string | null };
      assert.equal(delivered.notice_reason, null);
      assert.equal(
        (JSON.parse(delivered.result_json) as { limit?: string }).limit,
        "6000"
      );
      const refusing = db
        .prepare("SELECT notice_reason FROM usage_log WHERE request_id = ?")
        .get("legacy-refusing") as { notice_reason: string | null };
      assert.equal(refusing.notice_reason, "DECLINED");
      const timestamp = db
        .prepare("SELECT created_at FROM anomaly_log WHERE request_id = 'legacy-delivered'")
        .get() as { created_at: string };
      assert.equal(timestamp.created_at, expectedSeconds);
      assert.match(timestamp.created_at, /^(0|[1-9][0-9]*)$/);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    });

    // Reopening an already migrated database is read-only and keeps the rows.
    await reopenActors(fx);
    assert.deepEqual(anomalyCodes(fx, "legacy-delivered"), ["LEGACY"]);
    assert.equal(usageRow(fx, "legacy-delivered").notice_reason, null);
    assert.equal(usageRow(fx, "legacy-refusing").notice_reason, "DECLINED");
  } finally {
    await fx.cleanup();
  }
});

test("D 复审7：DECLINE 拒签通知未确认时，同号重复 invoke 持续 UNVERIFIABLE", async () => {
  const fx = await createFixture();
  try {
    const traced = traceGateway(
      wrapGateway(fx.gateway, {
        refuse: async () => {
          throw networkError("refusal reply lost before commit");
        }
      })
    );
    const { session, stats } = instrumentSession(fx.session);
    await reopenActors(fx, { gateway: traced.gateway, session });
    const call = fx.call("A", "5", "100", { limit: "1000", mode: "DECLINE" });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(
        fx.actors.invoke(call),
        (error: unknown) => error instanceof ActorError && error.code === "UNVERIFIABLE"
      );
    }
    assert.deepEqual(traced.trace.events, ["reserve", "account", "refuse:DECLINED"]);
    assert.equal(traced.trace.attempts.reserve, 1);
    assert.equal(traced.trace.attempts.account, 1);
    assert.equal(traced.trace.attempts.refuse, 1);
    assert.equal(traced.trace.attempts.confirm, 0);
    assert.deepEqual(stats, { attempts: 0, successes: 0, failures: 0 });
    assert.equal(fx.gateway.calls.refuse, 0);
    assert.equal(fx.gateway.receipts.get(call.request.requestId)?.status, "RESERVED");
    assert.equal(fx.gateway.gate, "OPEN");
    const row = usageRow(fx, call.request.requestId);
    assert.equal(row.state, "UNSIGNED");
    assert.equal(row.stage, "REFUSING");
    assert.equal(row.notice_reason, "DECLINED");
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
  } finally {
    await fx.cleanup();
  }
});

test("D 复审7：TIMEOUT 通知未确认时，同号重复 invoke 不重签也不伪报成功", async () => {
  const fx = await createFixture();
  try {
    const traced = traceGateway(
      wrapGateway(fx.gateway, {
        refuse: async () => {
          throw networkError("timeout refusal reply lost before commit");
        }
      })
    );
    const { session, stats } = instrumentSession(fx.session, {
      onAttempt: () => {
        traced.trace.events.push("sign:attempt");
        traced.trace.events.push("sign:timeout");
        throw timeoutError();
      }
    });
    await reopenActors(fx, { gateway: traced.gateway, session });
    const call = fx.call("A", "45", "100", { limit: "6000" });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(
        fx.actors.invoke(call),
        (error: unknown) => error instanceof ActorError && error.code === "UNVERIFIABLE"
      );
    }
    assert.deepEqual(traced.trace.events, [
      "reserve",
      "account",
      "sign:attempt",
      "sign:timeout",
      "refuse:TIMEOUT"
    ]);
    assert.equal(traced.trace.attempts.reserve, 1);
    assert.equal(traced.trace.attempts.account, 1);
    assert.equal(traced.trace.attempts.refuse, 1);
    assert.equal(traced.trace.attempts.confirm, 0);
    assert.deepEqual(stats, { attempts: 1, successes: 0, failures: 1 });
    assert.equal(fx.gateway.calls.refuse, 0);
    assert.equal(fx.gateway.receipts.get(call.request.requestId)?.status, "RESERVED");
    assert.equal(fx.gateway.gate, "OPEN");
    const row = usageRow(fx, call.request.requestId);
    assert.equal(row.state, "UNSIGNED");
    assert.equal(row.stage, "REFUSING");
    assert.equal(row.notice_reason, "TIMEOUT");
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
  } finally {
    await fx.cleanup();
  }
});

test("D 复审7：ANOMALY 终态的同号重复 invoke 仍报 ANOMALY，不重试网关", async () => {
  const fx = await createFixture();
  try {
    let corruptConfirmation = true;
    const corrupt = wrapGateway(fx.gateway, {
      confirm: async (id, input) => {
        const receipt = await fx.gateway.confirm(id, input);
        if (corruptConfirmation && receipt.status === "CONFIRMED") {
          return { ...receipt, digest: `0x${"ab".repeat(32)}` };
        }
        return receipt;
      }
    });
    const traced = traceGateway(corrupt);
    const { session, stats } = instrumentSession(fx.session);
    await reopenActors(fx, { gateway: traced.gateway, session });
    const call = fx.call("A", "45", "100", { limit: "6000" });
    await assert.rejects(
      fx.actors.invoke(call),
      (error: unknown) => error instanceof ActorError && error.code === "INTEGRITY"
    );
    assert.deepEqual(traced.trace.events, ["reserve", "account", "confirm"]);
    assert.deepEqual(stats, { attempts: 1, successes: 1, failures: 0 });

    const events = [...traced.trace.events];
    const history = await fx.actors.history(fx.provider("A"));
    await assert.rejects(
      fx.actors.invoke(call),
      (error: unknown) => error instanceof ActorError && error.code === "ANOMALY"
    );
    assert.deepEqual(traced.trace.events, events);
    assert.equal(traced.trace.attempts.confirm, 1);
    assert.deepEqual(stats, { attempts: 1, successes: 1, failures: 0 });
    assert.deepEqual(await fx.actors.history(fx.provider("A")), history);
    assert.equal(usageRow(fx, call.request.requestId).stage, "ANOMALY");
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
  } finally {
    await fx.cleanup();
  }
});

test("D 复审7：EXPIRED 终态的同号重复 invoke 仍报 EXPIRED，不重发确认", async () => {
  const fx = await createFixture();
  try {
    let failConfirmOnce = true;
    const lostReply = wrapGateway(fx.gateway, {
      confirm: async (id, input) => {
        if (failConfirmOnce) {
          failConfirmOnce = false;
          throw networkError("confirm reply lost before commit");
        }
        return fx.gateway.confirm(id, input);
      }
    });
    const traced = traceGateway(lostReply);
    const { session, stats } = instrumentSession(fx.session);
    await reopenActors(fx, { gateway: traced.gateway, session });
    const call = fx.call("A", "45", "100", { limit: "6000" });
    assert.equal((await fx.actors.invoke(call)).state, "VERIFYING");
    assert.deepEqual(traced.trace.events, ["reserve", "account", "confirm"]);
    assert.deepEqual(stats, { attempts: 1, successes: 1, failures: 0 });
    assert.equal(traced.trace.attempts.confirm, 1);

    fx.gateway.receipts.set(call.request.requestId, {
      requestId: call.request.requestId,
      status: "EXPIRED",
      digest: null
    });
    await assert.rejects(
      fx.actors.recover(call.request.requestId),
      (error: unknown) => error instanceof ActorError && error.code === "EXPIRED"
    );
    const events = [...traced.trace.events];
    const history = await fx.actors.history(fx.provider("A"));
    assert.equal(usageRow(fx, call.request.requestId).stage, "EXPIRED");

    await assert.rejects(
      fx.actors.invoke(call),
      (error: unknown) => error instanceof ActorError && error.code === "EXPIRED"
    );
    assert.deepEqual(traced.trace.events, events);
    assert.equal(traced.trace.attempts.confirm, 1);
    assert.deepEqual(stats, { attempts: 1, successes: 1, failures: 0 });
    assert.deepEqual(await fx.actors.history(fx.provider("A")), history);
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
  } finally {
    await fx.cleanup();
  }
});

test("D 复审8：已确认 DECLINED 的补签超时不改发 TIMEOUT 原因", async () => {
  const fx = await createFixture();
  try {
    let refuseRequests = 0;
    const strictRefusal = wrapGateway(fx.gateway, {
      refuse: async (id, input) => {
        refuseRequests += 1;
        if (input.reason !== "DECLINED") {
          throw new GatewayError("CONFLICT", "refusal reason changed");
        }
        return fx.gateway.refuse(id, input);
      }
    });
    const traced = traceGateway(strictRefusal);
    const { session, stats } = instrumentSession(fx.session, {
      onAttempt: (attempt) => {
        traced.trace.events.push("sign:attempt");
        if (attempt === 1) {
          traced.trace.events.push("sign:timeout");
          throw timeoutError();
        }
      },
      onSuccess: () => {
        traced.trace.events.push("sign:success");
      }
    });
    await reopenActors(fx, { gateway: traced.gateway, session });
    const call = fx.call("A", "45", "100", { limit: "6000", mode: "DECLINE" });
    assert.equal((await fx.actors.invoke(call)).state, "UNSIGNED");
    assert.equal(refuseRequests, 1);
    assert.equal(fx.gateway.receipts.get(call.request.requestId)?.status, "AWAITING_SIGNATURE");
    assert.equal(fx.gateway.gate, "PAUSED");

    traced.trace.events.length = 0;
    assert.equal((await fx.actors.recover(call.request.requestId)).state, "UNSIGNED");
    assert.deepEqual(traced.trace.events, [
      "lookup",
      "account",
      "sign:attempt",
      "sign:timeout"
    ]);
    assert.equal(refuseRequests, 1);
    assert.equal(traced.trace.attempts.refuse, 1);
    assert.equal(traced.trace.attempts.confirm, 0);
    assert.deepEqual(stats, { attempts: 1, successes: 0, failures: 1 });
    assert.deepEqual(traced.trace.refuseInputs, [
      { requestId: call.request.requestId, reason: "DECLINED" }
    ]);
    assert.equal(fx.gateway.receipts.get(call.request.requestId)?.status, "AWAITING_SIGNATURE");
    const afterTimeout = usageRow(fx, call.request.requestId);
    assert.equal(afterTimeout.stage, "UNSIGNED");
    assert.equal(afterTimeout.notice_reason, null);

    traced.trace.events.length = 0;
    assert.equal((await fx.actors.recover(call.request.requestId)).state, "ACCEPTED");
    assert.deepEqual(traced.trace.events, [
      "lookup",
      "account",
      "sign:attempt",
      "sign:success",
      "confirm"
    ]);
    assert.equal(refuseRequests, 1);
    assert.equal(traced.trace.attempts.refuse, 1);
    assert.equal(traced.trace.attempts.confirm, 1);
    assert.deepEqual(stats, { attempts: 2, successes: 1, failures: 1 });
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.nonce, "1");
  } finally {
    await fx.cleanup();
  }
});
