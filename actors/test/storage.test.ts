import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { Wallet } from "ethers";
import type { Call } from "../../protocol/v1.ts";
import { ActorError, createActors, type ActorHandle } from "../index.ts";
import {
  MemoryGateway,
  createFixture,
  offlineGateway,
  type ActorFixture
} from "./support.ts";

test("D 商家库从修订版 2 升级，保留已拒绝的编号和旧票，允许新单预留", async t => {
  const fx = await createFixture();
  t.after(() => fx.cleanup());
  const first = fx.call("A", "45", "100");
  await fx.actors.invoke(first);
  const old = await fx.actors.latest(fx.provider("A"));
  const over = fx.call("A", "5", "100", { limit: "499" });
  await assert.rejects(fx.actors.invoke(over), { code: "OVER_LIMIT" });
  // Model the dbad130 failure: revision 2 recorded a false OVER_LIMIT while
  // the gateway already held a valid reservation under the very same id.
  const shadowed = fx.call("A", "5", "100", { limit: "499" });
  await assert.rejects(fx.actors.invoke(shadowed), { code: "OVER_LIMIT" });
  const correct = { ...shadowed, request: {
    ...shadowed.request, limit: "500", user: fx.manifest.user.toLowerCase(), provider: fx.provider("A").toLowerCase()
  } };
  await fx.gateway.reserve(correct.request);
  await fx.actors.close();

  const db = new DatabaseSync(join(fx.dataDir, "A.sqlite"));
  try {
    db.exec(`
      ALTER TABLE request_decision RENAME TO new_decisions;
      CREATE TABLE request_decision (
        request_id TEXT NOT NULL PRIMARY KEY, user TEXT NOT NULL, epoch TEXT NOT NULL,
        provider TEXT NOT NULL, limit_amount TEXT NOT NULL, units TEXT NOT NULL,
        unit_price TEXT NOT NULL, fee TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('OVER_LIMIT')), created_at TEXT NOT NULL
      );
      INSERT INTO request_decision
        SELECT request_id, user, epoch, provider, limit_amount, units, unit_price, fee, outcome, created_at
        FROM new_decisions;
      DROP TABLE new_decisions;
      UPDATE store_meta SET value = '2' WHERE key = 'storage_revision';
    `);
  } finally {
    db.close();
  }

  await fx.open(offlineGateway());
  assert.deepEqual(await fx.actors.latest(fx.provider("A")), old);
  await assert.rejects(fx.actors.invoke(over), { code: "OVER_LIMIT" });
  await assert.rejects(fx.actors.invoke({ ...over, units: "4" }), { code: "CONFLICT" });
  await assert.rejects(fx.actors.invoke(correct), { code: "CONFLICT" });
  await fx.reopen();
  await assert.rejects(fx.actors.invoke({ ...over, units: "4" }), { code: "CONFLICT" });
  assert.equal((await fx.actors.invoke(correct)).state, "ACCEPTED");
  assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "5000");
});

function clientRow(fx: ActorFixture, provider: string): {
  last_nonce: string;
  cumulative_amount: string;
  pending_id: string | null;
  pending_ticket_json: string | null;
} {
  const db = new DatabaseSync(join(fx.dataDir, "client.sqlite"));
  try {
    const row = db
      .prepare(
        `SELECT last_nonce, cumulative_amount, pending_id, pending_ticket_json
         FROM signing_state WHERE user = ? AND epoch = ? AND provider = ?`
      )
      .get(fx.manifest.user.toLowerCase(), fx.epoch, provider.toLowerCase()) as
      | {
          last_nonce: string;
          cumulative_amount: string;
          pending_id: string | null;
          pending_ticket_json: string | null;
        }
      | undefined;
    assert.ok(row);
    return row;
  } finally {
    db.close();
  }
}

function acceptedSlot(fx: ActorFixture): {
  accepted_id: string;
  accepted_ticket_json: string;
  accepted_digest: string;
} {
  const db = new DatabaseSync(join(fx.dataDir, "A.sqlite"));
  try {
    const row = db
      .prepare(
        `SELECT accepted_id, accepted_ticket_json, accepted_digest
         FROM ticket_slot WHERE user = ? AND epoch = ? AND provider = ?`
      )
      .get(
        fx.manifest.user.toLowerCase(),
        fx.epoch,
        fx.provider("A").toLowerCase()
      ) as
      | {
          accepted_id: string | null;
          accepted_ticket_json: string | null;
          accepted_digest: string | null;
        }
      | undefined;
    assert.ok(row?.accepted_id && row.accepted_ticket_json && row.accepted_digest);
    return {
      accepted_id: row.accepted_id,
      accepted_ticket_json: row.accepted_ticket_json,
      accepted_digest: row.accepted_digest
    };
  } finally {
    db.close();
  }
}

test("D 输入校验：非法 uint、地址、阶段或编号均在预留前拒绝", async () => {
  const fx = await createFixture();
  try {
    const base = fx.call("A", "45", "100", { limit: "6000" });
    const variants: Array<[string, unknown]> = [
      ["units 0", { ...base, units: "0" }],
      ["units leading zero", { ...base, units: "01" }],
      ["units exponent", { ...base, units: "5e1" }],
      ["units decimal", { ...base, units: "1.5" }],
      ["unitPrice 0", { ...base, unitPrice: "0" }],
      ["limit 0", { ...base, request: { ...base.request, limit: "0" } }],
      ["wrong user", { ...base, request: { ...base.request, user: Wallet.createRandom().address } }],
      ["wrong epoch", { ...base, request: { ...base.request, epoch: "2" } }],
      ["unknown provider", { ...base, request: { ...base.request, provider: Wallet.createRandom().address } }],
      ["bad requestId", { ...base, request: { ...base.request, requestId: "bad id" } }],
      ["bad mode", { ...base, mode: "RETRY" }]
    ];
    for (const [label, variant] of variants) {
      await assert.rejects(
        fx.actors.invoke(variant as Call),
        (error: unknown) => error instanceof ActorError && error.code === "INVALID",
        label
      );
    }
    assert.equal(fx.gateway.calls.reserve, 0);
    assert.equal(fx.gateway.calls.confirm, 0);
    assert.deepEqual(await fx.actors.history(fx.provider("A")), []);
    assert.equal(await fx.actors.latest(fx.provider("A")), null);

    await assert.rejects(
      fx.actors.latest(Wallet.createRandom().address),
      (error: unknown) => error instanceof ActorError && error.code === "INVALID"
    );
    await assert.rejects(
      fx.actors.recover("bad id"),
      (error: unknown) => error instanceof ActorError && error.code === "INVALID"
    );
    await assert.rejects(
      fx.actors.recover("does-not-exist"),
      (error: unknown) => error instanceof ActorError && error.code === "NOT_FOUND"
    );
    await assert.rejects(
      createActors({} as never),
      (error: unknown) => error instanceof ActorError && error.code === "INVALID"
    );
  } finally {
    await fx.cleanup();
  }
});

test("D 离线重开：旧票保留、暂存不冒充、latest 不依赖网关", async () => {
  const fx = await createFixture();
  try {
    const first = fx.call("A", "45", "100", { limit: "6000" });
    assert.equal((await fx.actors.invoke(first)).state, "ACCEPTED");
    const oldTicket = await fx.actors.latest(fx.provider("A"));
    assert.ok(oldTicket);
    const dropped = fx.call("A", "5", "100", { limit: "500", mode: "DROP_REPLY" });
    assert.equal((await fx.actors.invoke(dropped)).state, "VERIFYING");

    await fx.reopen(offlineGateway());
    assert.deepEqual(await fx.actors.latest(fx.provider("A")), oldTicket);
    assert.equal(await fx.actors.latest(fx.provider("B")), null);
    assert.deepEqual(
      (await fx.actors.history(fx.provider("A"))).map((item) => item.state),
      ["ACCEPTED", "VERIFYING"]
    );
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 2);

    await fx.reopen(fx.gateway);
    assert.equal((await fx.actors.recover(dropped.request.requestId)).state, "ACCEPTED");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "5000");
  } finally {
    await fx.cleanup();
  }
});

test("D 部署身份：错配时拒绝打开且不清空原库，使用原 manifest 仍能恢复旧票", async () => {
  const fx = await createFixture();
  try {
    assert.equal((await fx.actors.invoke(fx.call("A", "45", "100", { limit: "6000" }))).state, "ACCEPTED");
    await fx.actors.close();

    const wrongManifest = { ...fx.manifest, vault: Wallet.createRandom().address };
    await assert.rejects(
      createActors({ ...fx.depsFor(fx.gateway), manifest: wrongManifest }),
      (error: unknown) => error instanceof ActorError && error.code === "INTEGRITY"
    );

    fx.actors = await fx.open();
    const ticket = await fx.actors.latest(fx.provider("A"));
    assert.equal(ticket?.voucher.cumulativeAmount, "4500");
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
  } finally {
    await fx.cleanup();
  }
});

test("D 跨轮重开：同一 dataDir 可换 session 进入 epoch 2，旧轮不占新票号", async () => {
  const fx = await createFixture();
  let actors2: ActorHandle | undefined;
  try {
    assert.equal((await fx.actors.invoke(fx.call("A", "45", "100", { limit: "6000" }))).state, "ACCEPTED");
    await fx.actors.close();

    const newSession = Wallet.createRandom();
    const manifest2 = { ...fx.manifest, session: newSession.address };
    const gateway2 = new MemoryGateway(manifest2, "2");
    actors2 = await createActors({
      ...fx.depsFor(gateway2, manifest2),
      epoch: "2",
      session: newSession
    });

    assert.equal(await actors2.latest(fx.provider("A")), null);
    assert.deepEqual(await actors2.history(fx.provider("A")), []);
    const call2: Call = {
      request: {
        requestId: "epoch2-a",
        user: manifest2.user,
        epoch: "2",
        provider: manifest2.providerA,
        limit: "100"
      },
      units: "1",
      unitPrice: "100"
    };
    assert.equal((await actors2.invoke(call2)).state, "ACCEPTED");
    assert.equal((await actors2.latest(fx.provider("A")))?.voucher.nonce, "1");
    assert.equal((await actors2.latest(fx.provider("A")))?.voucher.cumulativeAmount, "100");
    await actors2.close();
    actors2 = undefined;

    // The old epoch is still readable; its ticket belongs to the old session/epoch.
    fx.actors = await fx.open();
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.epoch, "1");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
  } finally {
    if (actors2 !== undefined) await actors2.close();
    await fx.cleanup();
  }
});

test("D 崩溃修复：商家暂存票已落库但客户端 pending 未落库，重开按票恢复进度", async () => {
  const fx = await createFixture();
  try {
    const call = fx.call("A", "45", "100", { limit: "6000", mode: "DROP_REPLY" });
    assert.equal((await fx.actors.invoke(call)).state, "VERIFYING");
    await fx.actors.close();

    const db = new DatabaseSync(join(fx.dataDir, "client.sqlite"));
    db.prepare(
      `UPDATE signing_state
       SET last_nonce = '0', cumulative_amount = '0',
           pending_id = NULL, pending_ticket_json = NULL
       WHERE user = ? AND epoch = ? AND provider = ?`
    ).run(fx.manifest.user.toLowerCase(), fx.epoch, fx.provider("A").toLowerCase());
    db.close();

    fx.actors = await fx.open();
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
    // Reconcile copied the verified provider pending ticket into client state.
    const repaired = clientRow(fx, fx.provider("A"));
    assert.equal(repaired.pending_id, call.request.requestId);
    assert.equal(repaired.last_nonce, "1");
    assert.equal(repaired.cumulative_amount, "4500");
    assert.equal((await fx.actors.recover(call.request.requestId)).state, "ACCEPTED");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");
  } finally {
    await fx.cleanup();
  }
});

test("D 崩溃修复：商家已收票但客户端 pending 未清，重开清掉残留 pending 并保留票", async () => {
  const fx = await createFixture();
  try {
    const call = fx.call("A", "45", "100", { limit: "6000" });
    assert.equal((await fx.actors.invoke(call)).state, "ACCEPTED");
    const accepted = acceptedSlot(fx);
    await fx.actors.close();

    const db = new DatabaseSync(join(fx.dataDir, "client.sqlite"));
    db.prepare(
      `UPDATE signing_state
       SET pending_id = ?, pending_ticket_json = ?
       WHERE user = ? AND epoch = ? AND provider = ?`
    ).run(
      accepted.accepted_id,
      accepted.accepted_ticket_json,
      fx.manifest.user.toLowerCase(),
      fx.epoch,
      fx.provider("A").toLowerCase()
    );
    db.close();

    fx.actors = await fx.open();
    const repaired = clientRow(fx, fx.provider("A"));
    assert.equal(repaired.pending_id, null);
    assert.equal(repaired.pending_ticket_json, null);
    assert.equal(repaired.last_nonce, "1");
    assert.equal(repaired.cumulative_amount, "4500");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
  } finally {
    await fx.cleanup();
  }
});

test("D 崩溃续签：usage 已落库但尚无票，重开用正确 session 经 recover 补齐一次", async () => {
  const fx = await createFixture();
  try {
    await fx.actors.close();
    const wrongSession = Wallet.createRandom();
    fx.actors = await createActors({ ...fx.depsFor(fx.gateway), session: wrongSession });
    const call = fx.call("A", "45", "100", { limit: "6000" });
    await assert.rejects(
      fx.actors.invoke(call),
      (error: unknown) => error instanceof ActorError && error.code === "INTEGRITY"
    );
    assert.equal(fx.gateway.calls.confirm, 0);
    assert.equal((await fx.actors.history(fx.provider("A")))[0].state, "VERIFYING");
    await fx.actors.close();

    fx.actors = await fx.open();
    assert.equal((await fx.actors.recover(call.request.requestId)).state, "ACCEPTED");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.nonce, "1");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");
    assert.equal((await fx.actors.history(fx.provider("A"))).length, 1);
    assert.equal(fx.gateway.calls.confirm, 1);
    assert.equal(fx.gateway.calls.reserve, 1);
  } finally {
    await fx.cleanup();
  }
});
