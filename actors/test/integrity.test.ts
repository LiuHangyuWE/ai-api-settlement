import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { Wallet, verifyTypedData } from "ethers";
import type { Confirmation } from "../../protocol/v1.ts";
import { domain, voucherDigest, voucherTypes } from "../../protocol/typed.ts";
import { ActorError } from "../index.ts";
import { createActors } from "../index.ts";
import { createFixture, wrapGateway } from "./support.ts";

test("D 签票：EIP-712 绑定会话与域，发给网关的票与 latest 收妥票一致", async () => {
  const fx = await createFixture();
  try {
    const sent: Confirmation[] = [];
    const gateway = wrapGateway(fx.gateway, {
      confirm: async (id, input) => {
        sent.push(structuredClone(input));
        return fx.gateway.confirm(id, input);
      }
    });
    await fx.reopen(gateway);
    const call = fx.call("A", "45", "100", { limit: "6000" });
    assert.equal((await fx.actors.invoke(call)).state, "ACCEPTED");

    assert.equal(sent.length, 1);
    assert.equal(sent[0].fee, "4500");
    const { voucher, signature } = sent[0].ticket;
    assert.deepEqual(voucher, {
      user: fx.manifest.user.toLowerCase(),
      provider: fx.provider("A").toLowerCase(),
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "4500"
    });
    const recovered = verifyTypedData(domain(fx.manifest), voucherTypes, voucher, signature);
    assert.equal(recovered.toLowerCase(), fx.session.address.toLowerCase());
    assert.notEqual(recovered.toLowerCase(), fx.manifest.user.toLowerCase());
    assert.notEqual(recovered.toLowerCase(), fx.provider("A").toLowerCase());

    const latest = await fx.actors.latest(fx.provider("A"));
    assert.deepEqual(latest, sent[0].ticket);
    const receipt = fx.gateway.receipts.get(call.request.requestId);
    assert.equal(receipt?.status, "CONFIRMED");
    assert.equal(receipt?.digest, voucherDigest(fx.manifest, voucher).toLowerCase());
  } finally {
    await fx.cleanup();
  }
});

test("D 存票：篡改暂存票金额后重开必须报完整性错误，不能静默收票", async () => {
  const fx = await createFixture();
  try {
    const call = fx.call("A", "45", "100", { limit: "6000", mode: "DROP_REPLY" });
    assert.equal((await fx.actors.invoke(call)).state, "VERIFYING");
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
    await fx.actors.close();

    const db = new DatabaseSync(join(fx.dataDir, "A.sqlite"));
    const row = db
      .prepare(
        "SELECT pending_ticket_json FROM ticket_slot WHERE user = ? AND epoch = ? AND provider = ?"
      )
      .get(
        fx.manifest.user.toLowerCase(),
        fx.epoch,
        fx.provider("A").toLowerCase()
      ) as { pending_ticket_json?: string } | undefined;
    assert.ok(row?.pending_ticket_json);
    const tampered = JSON.parse(row.pending_ticket_json) as {
      voucher: { cumulativeAmount: string };
      signature: string;
    };
    tampered.voucher.cumulativeAmount = "4499";
    db.prepare(
      "UPDATE ticket_slot SET pending_ticket_json = ? WHERE user = ? AND epoch = ? AND provider = ?"
    ).run(
      JSON.stringify(tampered),
      fx.manifest.user.toLowerCase(),
      fx.epoch,
      fx.provider("A").toLowerCase()
    );
    db.close();

    await assert.rejects(
      fx.open(),
      (error: unknown) => error instanceof ActorError && error.code === "INTEGRITY"
    );
  } finally {
    await fx.cleanup();
  }
});

test("D 验签：session signer 与 manifest.session 不符时拒绝签票，不向网关确认", async () => {
  const fx = await createFixture();
  try {
    await fx.actors.close();
    const wrongSession = Wallet.createRandom();
    fx.actors = await createActors({
      ...fx.depsFor(fx.gateway),
      session: wrongSession
    });
    const call = fx.call("A", "45", "100", { limit: "6000" });
    await assert.rejects(
      fx.actors.invoke(call),
      (error: unknown) => error instanceof ActorError && error.code === "INTEGRITY"
    );
    assert.equal(fx.gateway.calls.confirm, 0);
    assert.equal(await fx.actors.latest(fx.provider("A")), null);
    assert.deepEqual(await fx.actors.history(fx.provider("A")), [
      { requestId: call.request.requestId, units: "45", unitPrice: "100", fee: "4500", state: "VERIFYING" }
    ]);
  } finally {
    await fx.cleanup();
  }
});
