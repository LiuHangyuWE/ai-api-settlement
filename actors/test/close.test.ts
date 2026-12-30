import test from "node:test";
import assert from "node:assert/strict";
import { Wallet, verifyTypedData } from "ethers";
import type { Close } from "../../protocol/v1.ts";
import { closeTypes, domain } from "../../protocol/typed.ts";
import { ActorError, createActors } from "../index.ts";
import { GatewayError } from "../../protocol/http.ts";
import { createFixture, MemoryGateway, offlineGateway, wrapGateway } from "./support.ts";

function closeList(
  fx: Awaited<ReturnType<typeof createFixture>>,
  totalA: string,
  totalB: string
): Close {
  return {
    user: fx.manifest.user,
    epoch: fx.epoch,
    providerA: fx.manifest.providerA,
    providerB: fx.manifest.providerB,
    totalA,
    totalB
  };
}

function assertSigner(fx: Awaited<ReturnType<typeof createFixture>>, list: Close, sig: string, key: "A" | "B") {
  const recovered = verifyTypedData(domain(fx.manifest), closeTypes, list, sig);
  const expected = key === "A" ? fx.manifest.providerA : fx.manifest.providerB;
  assert.equal(recovered.toLowerCase(), expected.toLowerCase());
}

test("D 清账：未交付的 B 预留阻止离线双签，核实过期或明确拒绝后解除", async t => {
  const fx = await createFixture();
  t.after(() => fx.cleanup());
  const list = closeList(fx, "0", "0");
  const b = fx.call("B", "1", "5");
  await fx.reopen(wrapGateway(fx.gateway, {
    account: async () => { throw new GatewayError("CHAIN_UNAVAILABLE"); }
  }));
  await assert.rejects(fx.actors.invoke(b), { code: "UNVERIFIABLE" });
  await fx.reopen(offlineGateway());
  await assert.rejects(fx.actors.signClose(list), { code: "CONFLICT" });
  fx.gateway.receipts.set(b.request.requestId, { requestId: b.request.requestId, status: "EXPIRED", digest: null });
  await fx.reopen();
  await assert.rejects(fx.actors.invoke(b), { code: "EXPIRED" });
  await assert.rejects(fx.actors.invoke(fx.call("A", "2", "5", { limit: "5" })), { code: "OVER_LIMIT" });
  await fx.reopen(wrapGateway(fx.gateway, {
    reserve: async () => { throw new GatewayError("NO_BUDGET"); }
  }));
  await assert.rejects(fx.actors.invoke(fx.call("A", "1", "5")), { code: "NO_BUDGET" });
  await fx.reopen(offlineGateway());
  assertSigner(fx, list, (await fx.actors.signClose(list)).sigB, "B");
});

test("D 新轮次不继承旧轮的未核预留和待发拒签通知", async t => {
  const fx = await createFixture();
  t.after(() => fx.cleanup());
  await fx.reopen(wrapGateway(fx.gateway, {
    reserve: async r => {
      if (r.provider === fx.provider("A").toLowerCase()) throw new GatewayError("RETRY");
      return fx.gateway.reserve(r);
    },
    refuse: async () => { throw new GatewayError("RETRY"); }
  }));
  await assert.rejects(fx.actors.invoke(fx.call("A", "1", "5")), { code: "RETRY" });
  await assert.rejects(fx.actors.invoke(fx.call("B", "1", "5", { mode: "DECLINE" })), { code: "UNVERIFIABLE" });
  await fx.actors.close();
  const session = Wallet.createRandom();
  const manifest = { ...fx.manifest, session: session.address };
  fx.actors = await createActors({
    ...fx.depsFor(new MemoryGateway(manifest, "2"), manifest), session, epoch: "2"
  });
  const call = fx.call("A", "1", "5");
  call.request.epoch = "2";
  assert.equal((await fx.actors.invoke(call)).state, "ACCEPTED");
  const list = { ...closeList(fx, "5", "0"), epoch: "2" };
  assertSigner(fx, list, (await fx.actors.signClose(list)).sigA, "A");
});

test("D 清账：A 收 5000、B 收 1500，两商家签同一份 Close，未消费方核对 0 也签", async () => {
  const fx = await createFixture();
  try {
    assert.equal((await fx.actors.invoke(fx.call("A", "45", "100", { limit: "6000" }))).state, "ACCEPTED");
    assert.equal((await fx.actors.invoke(fx.call("A", "5", "100", { limit: "500" }))).state, "ACCEPTED");
    assert.equal((await fx.actors.invoke(fx.call("B", "15", "100", { limit: "1500" }))).state, "ACCEPTED");

    const before = { ...fx.gateway.calls };
    const list = closeList(fx, "5000", "1500");
    const signatures = await fx.actors.signClose(list);
    assertSigner(fx, list, signatures.sigA, "A");
    assertSigner(fx, list, signatures.sigB, "B");
    assert.deepEqual(fx.gateway.calls, before);

    // No consumption at B: totals 4500 / 0 still require B to sign zero.
    const fx2 = await createFixture();
    try {
      assert.equal((await fx2.actors.invoke(fx2.call("A", "45", "100", { limit: "6000" }))).state, "ACCEPTED");
      const zeroList = closeList(fx2, "4500", "0");
      const zeroSignatures = await fx2.actors.signClose(zeroList);
      assertSigner(fx2, zeroList, zeroSignatures.sigA, "A");
      assertSigner(fx2, zeroList, zeroSignatures.sigB, "B");
    } finally {
      await fx2.cleanup();
    }
  } finally {
    await fx.cleanup();
  }
});

test("D 清账：丢失确认回复时本地仍是 4500，须先 recover 后才能签 5000 的清单", async () => {
  const fx = await createFixture();
  try {
    assert.equal((await fx.actors.invoke(fx.call("A", "45", "100", { limit: "6000" }))).state, "ACCEPTED");
    const dropped = fx.call("A", "5", "100", { limit: "500", mode: "DROP_REPLY" });
    assert.equal((await fx.actors.invoke(dropped)).state, "VERIFYING");
    assert.equal((await fx.actors.latest(fx.provider("A")))?.voucher.cumulativeAmount, "4500");

    const gatewayList = closeList(fx, "5000", "0");
    const lookupsBefore = fx.gateway.calls.lookup;
    await assert.rejects(
      fx.actors.signClose(gatewayList),
      (error: unknown) => error instanceof ActorError && error.code === "CONFLICT"
    );
    assert.equal(fx.gateway.calls.lookup, lookupsBefore);

    assert.equal((await fx.actors.recover(dropped.request.requestId)).state, "ACCEPTED");
    const signatures = await fx.actors.signClose(gatewayList);
    assertSigner(fx, gatewayList, signatures.sigA, "A");
    assertSigner(fx, gatewayList, signatures.sigB, "B");
  } finally {
    await fx.cleanup();
  }
});

test("D 清账：拒签后补签成功的 4500 可列入清单，原 UNSIGNED 不再阻挡", async () => {
  const fx = await createFixture();
  try {
    const call = fx.call("A", "45", "100", { limit: "6000", mode: "DECLINE" });
    assert.equal((await fx.actors.invoke(call)).state, "UNSIGNED");
    assert.equal((await fx.actors.recover(call.request.requestId)).state, "ACCEPTED");
    const list = closeList(fx, "4500", "0");
    const signatures = await fx.actors.signClose(list);
    assertSigner(fx, list, signatures.sigA, "A");
    assertSigner(fx, list, signatures.sigB, "B");
  } finally {
    await fx.cleanup();
  }
});

test("D 清账：UNSIGNED、金额不符、错误轮次或商家顺序都拒绝，之后正确清单仍可签", async () => {
  const fx = await createFixture();
  try {
    const declined = fx.call("A", "45", "100", { limit: "6000", mode: "DECLINE" });
    assert.equal((await fx.actors.invoke(declined)).state, "UNSIGNED");
    await assert.rejects(
      fx.actors.signClose(closeList(fx, "0", "0")),
      (error: unknown) => error instanceof ActorError && error.code === "CONFLICT"
    );

    const fx2 = await createFixture();
    try {
      assert.equal((await fx2.actors.invoke(fx2.call("A", "45", "100", { limit: "6000" }))).state, "ACCEPTED");
      assert.equal((await fx2.actors.invoke(fx2.call("B", "15", "100", { limit: "1500" }))).state, "ACCEPTED");
      const valid = closeList(fx2, "4500", "1500");

      const cases: Array<[Close, string]> = [
        [{ ...valid, totalA: "4501" }, "CONFLICT"],
        [{ ...valid, totalB: "1499" }, "CONFLICT"],
        [{ ...valid, epoch: "2" }, "INVALID"],
        [{ ...valid, user: Wallet.createRandom().address }, "INVALID"],
        [{ ...valid, providerA: valid.providerB, providerB: valid.providerA }, "INVALID"]
      ];
      for (const [bad, code] of cases) {
        await assert.rejects(
          fx2.actors.signClose(bad),
          (error: unknown) => error instanceof ActorError && error.code === code
        );
      }
      const signatures = await fx2.actors.signClose(valid);
      assertSigner(fx2, valid, signatures.sigA, "A");
      assertSigner(fx2, valid, signatures.sigB, "B");
    } finally {
      await fx2.cleanup();
    }
  } finally {
    await fx.cleanup();
  }
});

test("D 清账：任一商家签名者不对应 manifest 地址时整体失败，不返回单份签名", async () => {
  const fx = await createFixture();
  try {
    assert.equal((await fx.actors.invoke(fx.call("A", "45", "100", { limit: "6000" }))).state, "ACCEPTED");
    assert.equal((await fx.actors.invoke(fx.call("B", "15", "100", { limit: "1500" }))).state, "ACCEPTED");
    const list = closeList(fx, "4500", "1500");

    await fx.actors.close();
    const wrongB = Wallet.createRandom();
    fx.actors = await createActors({
      ...fx.depsFor(fx.gateway),
      providers: { A: fx.providerA, B: wrongB }
    });
    let returned: unknown;
    try {
      returned = await fx.actors.signClose(list);
    } catch (error) {
      assert.ok(error instanceof ActorError);
      assert.equal(error.code, "INTEGRITY");
    }
    assert.equal(returned, undefined);
  } finally {
    await fx.cleanup();
  }
});
