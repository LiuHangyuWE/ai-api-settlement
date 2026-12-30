import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { createFixture } from "./support.ts";

test("D 千次累计：1,000 条流水、票号 1000、累计 5000、一张已收票零暂存", { timeout: 180000 }, async () => {
  const fx = await createFixture();
  try {
    const started = Date.now();
    for (let i = 1; i <= 1000; i += 1) {
      const call = fx.call("A", "1", "5", {
        limit: "5",
        requestId: `volume-${i}`
      });
      const usage = await fx.actors.invoke(call);
      assert.equal(usage.state, "ACCEPTED", `call ${i}`);
      assert.equal(usage.fee, "5", `call ${i}`);
    }

    const history = await fx.actors.history(fx.provider("A"));
    assert.equal(history.length, 1000);
    assert.equal(history[0].requestId, "volume-1");
    assert.equal(history[999].requestId, "volume-1000");
    assert.equal(history.every((item) => item.state === "ACCEPTED" && item.fee === "5"), true);
    assert.equal(history.reduce((sum, item) => sum + BigInt(item.fee), 0n), 5000n);

    const latest = await fx.actors.latest(fx.provider("A"));
    assert.ok(latest);
    assert.equal(latest.voucher.nonce, "1000");
    assert.equal(latest.voucher.cumulativeAmount, "5000");

    const db = new DatabaseSync(join(fx.dataDir, "A.sqlite"));
    try {
      const slot = db
        .prepare(
          `SELECT accepted_id, pending_id, pending_ticket_json
           FROM ticket_slot WHERE user = ? AND epoch = ? AND provider = ?`
        )
        .get(
          fx.manifest.user.toLowerCase(),
          fx.epoch,
          fx.provider("A").toLowerCase()
        ) as
        | {
            accepted_id: string | null;
            pending_id: string | null;
            pending_ticket_json: string | null;
          }
        | undefined;
      assert.ok(slot);
      assert.equal(slot.accepted_id, "volume-1000");
      assert.equal(slot.pending_id, null);
      assert.equal(slot.pending_ticket_json, null);
      const count = db
        .prepare("SELECT COUNT(*) AS count FROM usage_log WHERE user = ? AND epoch = ?")
        .get(fx.manifest.user.toLowerCase(), fx.epoch) as { count: number };
      assert.equal(count.count, 1000);
    } finally {
      db.close();
    }

    assert.equal(fx.gateway.calls.reserve, 1000);
    assert.equal(fx.gateway.calls.confirm, 1000);
    assert.equal(fx.gateway.calls.lookup, 0);
    assert.equal(fx.gateway.calls.account, 1000);
    assert.equal(fx.gateway.calls.refuse, 0);
    assert.equal(fx.gateway.calls.prepareClose, 0);
    console.log(`D 1,000 sequential invokes: ${Date.now() - started} ms`);
  } finally {
    await fx.cleanup();
  }
});
