import test from "node:test";
import assert from "node:assert/strict";
import { expectedFor } from "../expected.ts";
import { scenarios } from "../scenarios.ts";
import { compareExpected } from "../verify.ts";
import { FakeWorld, fixtureDeps } from "./support.ts";

test("E 场景 fixture | 陈旧的 BASIC 账户快照会等待同步而不是直接通过", async () => {
  const { world, deps } = fixtureDeps();
  const original = world.gateway.account.bind(world.gateway);
  let calls = 0;
  world.gateway.account = async user => {
    const current = await original(user);
    calls += 1;
    if (calls === 1) {
      return {
        ...current,
        blockNumber: "1",
        balance: "10000",
        settledA: "0",
        settledB: "0",
        available: "5500",
      };
    }
    return current;
  };
  deps.syncTimeoutMs = 1000;
  const observation = await scenarios.BASIC(deps);
  assert.ok(calls >= 2, "应跳过陈旧快照后再次读取");
  assert.deepEqual(compareExpected(expectedFor("BASIC"), observation.actual), []);
});

test("E 场景 fixture | 一直陈旧的 BASIC 账户快照不能被判为通过", async () => {
  const { world, deps } = fixtureDeps();
  const original = world.gateway.account.bind(world.gateway);
  world.gateway.account = async user => ({
    ...(await original(user)),
    blockNumber: "1",
    balance: "10000",
    settledA: "0",
    settledB: "0",
    available: "5500",
  });
  deps.syncTimeoutMs = 100;
  await assert.rejects(scenarios.BASIC(deps), /等待超时/);
});

test("E 场景 fixture | BASIC 登记回执摘要不符时指出 registration 字段", async () => {
  const { world, deps } = fixtureDeps();
  const original = world.gateway.lookup.bind(world.gateway);
  world.gateway.lookup = async id => {
    const receipt = await original(id);
    if (receipt.status !== "CONFIRMED") throw new Error("expected confirmed receipt");
    return { ...receipt, digest: "0xwrong" };
  };
  const observation = await scenarios.BASIC(deps);
  const mismatches = compareExpected(expectedFor("BASIC"), observation.actual);
  assert.ok(mismatches.some(item => item.path === "registration.digestMatches"));
});

test("E 场景 fixture | S2 重复 requestId 或 VERIFYING 流水不能通过", async () => {
  const { world, deps } = fixtureDeps();
  const original = world.actors.history.bind(world.actors);
  world.actors.history = async provider => {
    const list = await original(provider);
    const last = list[list.length - 1];
    return [
      ...list.slice(0, -1),
      { ...last, requestId: list[0].requestId, state: "VERIFYING" as const },
    ];
  };
  const observation = await scenarios.S2(deps);
  const mismatches = compareExpected(expectedFor("S2"), observation.actual);
  assert.ok(mismatches.some(item => item.path === "historyIntegrity.uniqueRequestIds"));
  assert.ok(mismatches.some(item => item.path === "historyIntegrity.allAccepted"));
  assert.ok(mismatches.some(item => item.path === "noPendingTicket"));
});

test("E 场景 fixture | S3 恢复自动出块第一次失败时 finally 会重试", async () => {
  const { world, deps } = fixtureDeps();
  const original = world.chain.setAutomine.bind(world.chain);
  let restoreCalls = 0;
  world.chain.setAutomine = async enabled => {
    if (enabled) {
      restoreCalls += 1;
      if (restoreCalls === 1) throw new Error("temporary restore failure");
    }
    await original(enabled);
  };
  await assert.rejects(scenarios.S3(deps), /temporary restore failure/);
  assert.ok(restoreCalls >= 2, "finally 应再次尝试恢复");
  assert.equal(world.automine, true);
});

test("E 场景 fixture | 清单签名被篡改时 FakeWorld 和 S4A 拒绝", async () => {
  const { world, deps } = fixtureDeps();
  const original = world.actors.signClose.bind(world.actors);
  world.actors.signClose = async list => ({ ...(await original(list)), sigB: "0xbad" });
  await assert.rejects(scenarios.S4A(deps), /invalid close signature/);
});

test("E 场景 fixture | 证据写入失败时场景失败", async () => {
  const world = new FakeWorld();
  const deps = world.deps(async () => {
    throw new Error("证据写入失败");
  });
  await assert.rejects(scenarios.BASIC(deps), /证据写入失败/);
});
