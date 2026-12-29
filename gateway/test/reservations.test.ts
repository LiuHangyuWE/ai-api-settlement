import test from "node:test";
import assert from "node:assert/strict";
import { GatewayError } from "../../protocol/http.ts";
import type { Code } from "../../protocol/http.ts";
import type { Reservation, Snapshot, SnapshotReader } from "../../protocol/v1.ts";
import { readSequence } from "../../testing/doubles.ts";
import { sample } from "../../testing/sample.ts";
import { closeLedgerDatabase, openLedgerDatabase } from "../db.ts";
import { createGateway } from "../gateway.ts";

function constantSnapshotReader(snapshots: Snapshot[], delayMs = 0): SnapshotReader {
  const byUser = new Map<string, Snapshot>();
  for (const snap of snapshots) {
    byUser.set(snap.user.toLowerCase(), structuredClone(snap));
  }
  return async (user) => {
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    const found = byUser.get(user.toLowerCase());
    if (!found) {
      throw new Error(`snapshot not found for ${user}`);
    }
    return structuredClone(found);
  };
}

async function assertGatewayError(promise: Promise<unknown>, expectedCode: Code): Promise<GatewayError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof GatewayError, `expected GatewayError(${expectedCode}), got ${String(caught)}`);
  assert.equal(caught.code, expectedCode);
  return caught;
}

test("C 第一批 | 单笔正常预留、平铺账户视图与未知编号查询", async () => {
  const { manifest, snapshot, reservation } = sample();
  const db = openLedgerDatabase(":memory:", manifest);
  try {
    const gateway = createGateway({
      manifest,
      db,
      readSnapshot: constantSnapshotReader([snapshot]),
    });

    const initial = await gateway.account(snapshot.user);
    assert.equal("snapshot" in initial, false);
    assert.deepEqual(initial, {
      user: snapshot.user.toLowerCase(),
      blockNumber: "2",
      epoch: "1",
      session: snapshot.session.toLowerCase(),
      phase: "ACTIVE",
      deadline: "0",
      balance: "10000",
      settledA: "0",
      settledB: "0",
      runId: manifest.runId,
      registeredA: "0",
      registeredB: "0",
      reserved: "0",
      available: "10000",
      gate: "OPEN",
    });

    const receipt = await gateway.reserve(reservation);
    assert.deepEqual(receipt, {
      requestId: "v1-a-001",
      status: "RESERVED",
      digest: null,
    });

    const lookedUp = await gateway.lookup("v1-a-001");
    assert.deepEqual(lookedUp, receipt);

    const after = await gateway.account(snapshot.user);
    assert.equal(after.reserved, "6000");
    assert.equal(after.available, "4000");
    assert.equal(after.registeredA, "0");
    assert.equal(after.registeredB, "0");
    assert.equal(after.gate, "OPEN");

    await assertGatewayError(gateway.lookup("unknown-request-001"), "NOT_FOUND");
  } finally {
    closeLedgerDatabase(db);
  }
});

test("C 第一批 | S1 预留部分：双商家并发各申请 6000 仅一笔成功，余 4000", async () => {
  const { manifest, snapshot, reservation } = sample();
  const reqA: Reservation = { ...reservation };
  const reqB: Reservation = {
    requestId: "v1-b-001",
    user: snapshot.user,
    epoch: snapshot.epoch,
    provider: manifest.providerB,
    limit: "6000",
  };

  const db = openLedgerDatabase(":memory:", manifest);
  try {
    // 注入轻微异步等待，确保两笔请求同时进入快照读取阶段再竞争同一事务。
    const gateway = createGateway({
      manifest,
      db,
      readSnapshot: constantSnapshotReader([snapshot], 5),
    });

    const settled = await Promise.allSettled([gateway.reserve(reqA), gateway.reserve(reqB)]);
    const pairs = [
      { req: reqA, result: settled[0]! },
      { req: reqB, result: settled[1]! },
    ];

    const fulfilled = pairs.filter((p) => p.result.status === "fulfilled");
    const rejected = pairs.filter((p) => p.result.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);

    const winner = fulfilled[0]!;
    const loser = rejected[0]!;

    assert.equal(winner.result.status, "fulfilled");
    assert.deepEqual(winner.result.value, {
      requestId: winner.req.requestId,
      status: "RESERVED",
      digest: null,
    });

    assert.equal(loser.result.status, "rejected");
    assert.ok(loser.result.reason instanceof GatewayError);
    assert.equal(loser.result.reason.code, "NO_BUDGET");

    // 两笔都返回后，不确认任何一笔，核对账户与持久回执。
    const account = await gateway.account(snapshot.user);
    assert.equal(account.reserved, "6000");
    assert.equal(account.available, "4000");
    assert.equal(account.registeredA, "0");
    assert.equal(account.registeredB, "0");
    assert.equal(account.gate, "OPEN");

    assert.deepEqual(await gateway.lookup(winner.req.requestId), {
      requestId: winner.req.requestId,
      status: "RESERVED",
      digest: null,
    });
    await assertGatewayError(gateway.lookup(loser.req.requestId), "NO_BUDGET");
  } finally {
    closeLedgerDatabase(db);
  }
});

test("C 第一批 | X1 预留部分：胜败方重试、改参冲突、断网重试与同号并发", async () => {
  const { manifest, snapshot, reservation } = sample();
  const reqA: Reservation = { ...reservation };
  const reqB: Reservation = {
    requestId: "v1-b-001",
    user: snapshot.user,
    epoch: snapshot.epoch,
    provider: manifest.providerB,
    limit: "6000",
  };

  let online = true;
  const reader: SnapshotReader = async (user) => {
    if (!online) {
      throw new Error("rpc offline");
    }
    if (user.toLowerCase() !== snapshot.user.toLowerCase()) {
      throw new Error("wrong user");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    return structuredClone(snapshot);
  };

  const db = openLedgerDatabase(":memory:", manifest);
  try {
    const gateway = createGateway({ manifest, db, readSnapshot: reader });

    const [resA, resB] = await Promise.allSettled([gateway.reserve(reqA), gateway.reserve(reqB)]);
    const winner = resA.status === "fulfilled" ? reqA : reqB;
    const loser = resA.status === "fulfilled" ? reqB : reqA;

    // 胜方原样重发（含地址小写变体）不重复占额。
    const replayWinner = await gateway.reserve({
      ...winner,
      user: winner.user.toLowerCase(),
      provider: winner.provider.toLowerCase(),
    });
    assert.deepEqual(replayWinner, {
      requestId: winner.requestId,
      status: "RESERVED",
      digest: null,
    });

    // 胜方同号改上限返回 CONFLICT。
    await assertGatewayError(gateway.reserve({ ...winner, limit: "5000" }), "CONFLICT");

    // 败方原样重发和查询均返回 NO_BUDGET；改上限返回 CONFLICT。
    await assertGatewayError(gateway.reserve(loser), "NO_BUDGET");
    await assertGatewayError(gateway.lookup(loser.requestId), "NO_BUDGET");
    await assertGatewayError(gateway.reserve({ ...loser, limit: "1000" }), "CONFLICT");

    // 断网后，已有编号的原样重试仍直接返回持久化的原回执或原错误，不被重新判定。
    online = false;
    assert.deepEqual(await gateway.reserve(winner), {
      requestId: winner.requestId,
      status: "RESERVED",
      digest: null,
    });
    await assertGatewayError(gateway.reserve(loser), "NO_BUDGET");

    online = true;
    const account = await gateway.account(snapshot.user);
    assert.equal(account.reserved, "6000");
    assert.equal(account.available, "4000");
  } finally {
    closeLedgerDatabase(db);
  }

  // 独立测试：同号并发请求只写入一笔，两次返回同一回执。
  const dbConcurrent = openLedgerDatabase(":memory:", manifest);
  try {
    const gateway = createGateway({
      manifest,
      db: dbConcurrent,
      readSnapshot: constantSnapshotReader([snapshot], 10),
    });

    const [first, second] = await Promise.all([gateway.reserve(reqA), gateway.reserve(reqA)]);
    assert.deepEqual(first, { requestId: reqA.requestId, status: "RESERVED", digest: null });
    assert.deepEqual(second, first);

    const countRow = dbConcurrent
      .prepare("SELECT COUNT(*) AS count FROM reservation")
      .get() as { count: number };
    assert.equal(countRow.count, 1);

    const account = await gateway.account(snapshot.user);
    assert.equal(account.reserved, "6000");
    assert.equal(account.available, "4000");
  } finally {
    closeLedgerDatabase(dbConcurrent);
  }
});

test("C 第一批 | 同商家在途限制 BUSY 与精确占满边界 available=0", async () => {
  const { manifest, snapshot, reservation } = sample();
  const db = openLedgerDatabase(":memory:", manifest);
  try {
    const gateway = createGateway({
      manifest,
      db,
      readSnapshot: constantSnapshotReader([snapshot]),
    });

    const rA1 = await gateway.reserve(reservation);
    assert.equal(rA1.status, "RESERVED");

    // 同商家 A 已有在途，再申请 1 应返回 BUSY，且持久化拒绝记录。
    const reqA2: Reservation = {
      requestId: "v1-a-002",
      user: snapshot.user,
      epoch: snapshot.epoch,
      provider: manifest.providerA,
      limit: "1",
    };
    await assertGatewayError(gateway.reserve(reqA2), "BUSY");
    await assertGatewayError(gateway.lookup("v1-a-002"), "BUSY");

    // 另一商家 B 恰好申请剩余的 4000 应放行，可用额度为字符串 "0" 且仍为 OPEN。
    const reqB: Reservation = {
      requestId: "v1-b-001",
      user: snapshot.user,
      epoch: snapshot.epoch,
      provider: manifest.providerB,
      limit: "4000",
    };
    const rB = await gateway.reserve(reqB);
    assert.deepEqual(rB, { requestId: "v1-b-001", status: "RESERVED", digest: null });

    const account = await gateway.account(snapshot.user);
    assert.equal(account.reserved, "10000");
    assert.equal(account.available, "0");
    assert.equal(account.gate, "OPEN");
  } finally {
    closeLedgerDatabase(db);
  }
});

test("C 第一批 | 无效请求校验 INVALID 不改账本与多用户严格隔离", async () => {
  const { manifest, snapshot, reservation } = sample();
  const user2 = "0x2222222222222222222222222222222222222222";
  const session2 = "0x3333333333333333333333333333333333333333";
  const snapshotUser2: Snapshot = {
    ...snapshot,
    user: user2,
    session: session2,
    balance: "25000",
  };

  const db = openLedgerDatabase(":memory:", manifest);
  try {
    const gateway = createGateway({
      manifest,
      db,
      readSnapshot: constantSnapshotReader([snapshot, snapshotUser2]),
    });

    const overflowUint256 = (2n ** 256n).toString();
    const invalidInputs: unknown[] = [
      null,
      [],
      { ...reservation, limit: "0" },
      { ...reservation, limit: "01" },
      { ...reservation, limit: "-100" },
      { ...reservation, limit: 6000 },
      { ...reservation, limit: overflowUint256 },
      { ...reservation, epoch: "01" },
      { ...reservation, epoch: "-1" },
      { ...reservation, epoch: 1 },
      { ...reservation, user: "0x0000000000000000000000000000000000000000" },
      { ...reservation, user: "0x1234" },
      { ...reservation, provider: "0x0000000000000000000000000000000000000000" },
      { ...reservation, provider: "0x4444444444444444444444444444444444444444" },
      { ...reservation, requestId: "" },
      { ...reservation, requestId: "bad id" },
      { ...reservation, requestId: "a".repeat(65) },
    ];

    for (const bad of invalidInputs) {
      await assertGatewayError(gateway.reserve(bad as Reservation), "INVALID");
    }

    // 确认无效请求未写入任何账本表。
    const resCount = (db.prepare("SELECT COUNT(*) AS c FROM reservation").get() as { c: number }).c;
    const rejCount = (db.prepare("SELECT COUNT(*) AS c FROM rejected_request").get() as { c: number }).c;
    const snapCount = (db.prepare("SELECT COUNT(*) AS c FROM account_snapshot").get() as { c: number }).c;
    assert.equal(resCount, 0);
    assert.equal(rejCount, 0);
    assert.equal(snapCount, 0);

    // 两位用户独立预留与查询，互不影响。
    await gateway.reserve(reservation);
    await gateway.reserve({
      requestId: "u2-a-001",
      user: user2,
      epoch: "1",
      provider: manifest.providerA,
      limit: "10000",
    });

    const acc1 = await gateway.account(snapshot.user);
    const acc2 = await gateway.account(user2);
    assert.equal(acc1.user, snapshot.user.toLowerCase());
    assert.equal(acc1.balance, "10000");
    assert.equal(acc1.reserved, "6000");
    assert.equal(acc1.available, "4000");

    assert.equal(acc2.user, user2.toLowerCase());
    assert.equal(acc2.balance, "25000");
    assert.equal(acc2.reserved, "10000");
    assert.equal(acc2.available, "15000");
  } finally {
    closeLedgerDatabase(db);
  }

  // 防御校验：若 SnapshotReader 错误返回首位用户的快照给另一用户，网关拒绝套用。
  const dbMismatch = openLedgerDatabase(":memory:", manifest);
  try {
    const gateway = createGateway({
      manifest,
      db: dbMismatch,
      readSnapshot: async () => structuredClone(snapshot),
    });
    await assertGatewayError(gateway.account(user2), "CHAIN_UNAVAILABLE");
    await assertGatewayError(
      gateway.reserve({
        requestId: "u2-mismatch-001",
        user: user2,
        epoch: "1",
        provider: manifest.providerA,
        limit: "1000",
      }),
      "CHAIN_UNAVAILABLE",
    );
    const rejCount = (dbMismatch.prepare("SELECT COUNT(*) AS c FROM rejected_request").get() as { c: number }).c;
    assert.equal(rejCount, 0);
  } finally {
    closeLedgerDatabase(dbMismatch);
  }
});

test("C 第一批 | 大额 uint256 运算、旧区块不回退、断网临时故障与异常停单", async () => {
  const { manifest, snapshot } = sample();

  // 1) 超 Number 安全整数范围的 bigint 计算。
  const bigBalance = "1000000000000000000000000000000";
  const bigLimit = "600000000000000000000000000000";
  const bigExpectedAvail = "400000000000000000000000000000";
  const dbBig = openLedgerDatabase(":memory:", manifest);
  try {
    const bigSnap: Snapshot = { ...snapshot, balance: bigBalance };
    const gateway = createGateway({
      manifest,
      db: dbBig,
      readSnapshot: constantSnapshotReader([bigSnap]),
    });
    await gateway.reserve({
      requestId: "big-a-001",
      user: snapshot.user,
      epoch: "1",
      provider: manifest.providerA,
      limit: bigLimit,
    });
    const acc = await gateway.account(snapshot.user);
    assert.equal(acc.reserved, bigLimit);
    assert.equal(acc.available, bigExpectedAvail);
  } finally {
    closeLedgerDatabase(dbBig);
  }

  // 2) 旧区块不回退、断网不写永久拒绝，且历史快照在断网时返回 UNAVAILABLE + available: null。
  const dbSeq = openLedgerDatabase(":memory:", manifest);
  try {
    const snapBlock5: Snapshot = { ...snapshot, blockNumber: "5", balance: "10000" };
    const snapStaleBlock2: Snapshot = { ...snapshot, blockNumber: "2", balance: "99999" };
    const gateway = createGateway({
      manifest,
      db: dbSeq,
      readSnapshot: readSequence(
        snapBlock5,
        snapStaleBlock2,
        new Error("rpc offline"),
        new Error("rpc offline"),
      ),
    });

    const acc1 = await gateway.account(snapshot.user);
    assert.equal(acc1.blockNumber, "5");
    assert.equal(acc1.balance, "10000");

    // 收到更旧区块 2，不得覆盖区块 5 的状态，且不得视为当前已核实。
    const acc2 = await gateway.account(snapshot.user);
    assert.equal(acc2.blockNumber, "5");
    assert.equal(acc2.balance, "10000");
    assert.equal(acc2.gate, "UNAVAILABLE");
    assert.equal(acc2.available, null);

    // 断网时新预留返回 CHAIN_UNAVAILABLE，且不写入 rejected_request。
    await assertGatewayError(
      gateway.reserve({
        requestId: "offline-001",
        user: snapshot.user,
        epoch: "1",
        provider: manifest.providerA,
        limit: "1000",
      }),
      "CHAIN_UNAVAILABLE",
    );
    await assertGatewayError(gateway.lookup("offline-001"), "NOT_FOUND");

    // 断网时查询已有历史快照的用户，返回 UNAVAILABLE 和 available: null。
    const offlineAcc = await gateway.account(snapshot.user);
    assert.equal(offlineAcc.gate, "UNAVAILABLE");
    assert.equal(offlineAcc.available, null);
    assert.equal(offlineAcc.blockNumber, "5");
  } finally {
    closeLedgerDatabase(dbSeq);
  }

  // 3) 水位高于登记累计或计算结果为负时，必须停单 PAUSED、available 为 null 且记录暂停原因。
  const dbAnomaly = openLedgerDatabase(":memory:", manifest);
  try {
    const anomalySnap: Snapshot = { ...snapshot, settledA: "500" };
    const gateway = createGateway({
      manifest,
      db: dbAnomaly,
      readSnapshot: constantSnapshotReader([anomalySnap]),
    });

    await assertGatewayError(
      gateway.reserve({
        requestId: "anomaly-001",
        user: snapshot.user,
        epoch: "1",
        provider: manifest.providerA,
        limit: "1000",
      }),
      "NOT_OPEN",
    );

    const acc = await gateway.account(snapshot.user);
    assert.equal(acc.gate, "PAUSED");
    assert.equal(acc.available, null);

    const control = dbAnomaly
      .prepare("SELECT closing, pause_reason FROM account_control WHERE user = ? AND epoch = ?")
      .get(snapshot.user.toLowerCase(), "1") as { closing: number; pause_reason: string | null };
    assert.equal(control.closing, 0);
    assert.equal(control.pause_reason, "SETTLED_A_EXCEEDS_REGISTERED");
  } finally {
    closeLedgerDatabase(dbAnomaly);
  }

  // 4) 可用额度为负时必须停单 PAUSED、available 为 null 且记录 NEGATIVE_AVAILABLE，不得截成 0。
  const dbNegative = openLedgerDatabase(":memory:", manifest);
  try {
    const snapLowBalance: Snapshot = { ...snapshot, blockNumber: "3", balance: "5000" };
    const gateway = createGateway({
      manifest,
      db: dbNegative,
      readSnapshot: readSequence(snapshot, snapLowBalance, snapLowBalance),
    });
    await gateway.reserve({
      requestId: "neg-a-001",
      user: snapshot.user,
      epoch: "1",
      provider: manifest.providerA,
      limit: "6000",
    });

    const acc = await gateway.account(snapshot.user);
    assert.equal(acc.gate, "PAUSED");
    assert.equal(acc.available, null);
    assert.equal(acc.reserved, "6000");

    const control = dbNegative
      .prepare("SELECT pause_reason FROM account_control WHERE user = ? AND epoch = ?")
      .get(snapshot.user.toLowerCase(), "1") as { pause_reason: string | null };
    assert.equal(control.pause_reason, "NEGATIVE_AVAILABLE");

    await assertGatewayError(
      gateway.reserve({
        requestId: "neg-b-001",
        user: snapshot.user,
        epoch: "1",
        provider: manifest.providerB,
        limit: "1",
      }),
      "NOT_OPEN",
    );
  } finally {
    closeLedgerDatabase(dbNegative);
  }
});

test("C 第一批 | 同轮重同步不覆盖本地累计、跨轮历史可查不占新轮与非开放状态 NOT_OPEN", async () => {
  const { manifest, snapshot, reservation } = sample();

  // 1) 同轮同步不覆盖本地 provider_ledger 已登记累计；跨轮后旧预留转 EXPIRED 且不占新轮资金。
  const db = openLedgerDatabase(":memory:", manifest);
  try {
    let currentSnap: Snapshot = { ...snapshot, blockNumber: "2", epoch: "1", balance: "10000" };
    const gateway = createGateway({
      manifest,
      db,
      readSnapshot: async (user) => {
        if (user.toLowerCase() !== snapshot.user.toLowerCase()) {
          throw new Error("wrong user");
        }
        return structuredClone(currentSnap);
      },
    });

    await gateway.account(snapshot.user);
    // 模拟本地已有已登记累计 4500（验证同轮更高区块快照不覆盖本地 registered_total）。
    db.prepare(
      `UPDATE provider_ledger
       SET last_nonce = '1', registered_total = '4500', last_digest = '0xabc'
       WHERE user = ? AND epoch = '1' AND provider = ?`,
    ).run(snapshot.user.toLowerCase(), manifest.providerA.toLowerCase());

    currentSnap = { ...snapshot, blockNumber: "3", epoch: "1", balance: "5500", settledA: "4500" };
    const synced = await gateway.account(snapshot.user);
    assert.equal(synced.registeredA, "4500");
    assert.equal(synced.settledA, "4500");
    assert.equal(synced.available, "5500");
    assert.equal(synced.gate, "OPEN");

    // 本轮预留一笔 2000，再跨入 epoch 2。
    const rEpoch1 = await gateway.reserve({ ...reservation, limit: "2000" });
    assert.equal(rEpoch1.status, "RESERVED");

    currentSnap = {
      ...snapshot,
      blockNumber: "10",
      epoch: "2",
      balance: "10000",
      settledA: "0",
      settledB: "0",
    };
    const accEpoch2 = await gateway.account(snapshot.user);
    assert.equal(accEpoch2.epoch, "2");
    assert.equal(accEpoch2.registeredA, "0");
    assert.equal(accEpoch2.reserved, "0");
    assert.equal(accEpoch2.available, "10000");
    assert.equal(accEpoch2.gate, "OPEN");

    // 旧轮历史回执仍可查（已过期），同参数重发返回原过期回执，复用旧号到新轮报 CONFLICT。
    assert.deepEqual(await gateway.lookup(reservation.requestId), {
      requestId: reservation.requestId,
      status: "EXPIRED",
      digest: null,
    });
    assert.deepEqual(await gateway.reserve({ ...reservation, limit: "2000" }), {
      requestId: reservation.requestId,
      status: "EXPIRED",
      digest: null,
    });
    await assertGatewayError(
      gateway.reserve({ ...reservation, epoch: "2", limit: "2000" }),
      "CONFLICT",
    );
  } finally {
    closeLedgerDatabase(db);
  }

  // 2) 非开放阶段（EMPTY / FROZEN / CLOSED）与轮次不符均返回 NOT_OPEN 并持久化拒绝。
  const nonOpenCases: Array<{
    label: string;
    snap: Snapshot;
    reqEpoch: string;
    expectedGate: "UNAVAILABLE" | "FROZEN" | "CLOSED" | "OPEN";
  }> = [
    {
      label: "empty",
      snap: {
        ...snapshot,
        epoch: "0",
        phase: "EMPTY",
        session: "0x0000000000000000000000000000000000000000",
        balance: "0",
        settledA: "0",
        settledB: "0",
        deadline: "0",
      },
      reqEpoch: "1",
      expectedGate: "UNAVAILABLE",
    },
    {
      label: "frozen",
      snap: { ...snapshot, phase: "FROZEN", deadline: "1700086400" },
      reqEpoch: "1",
      expectedGate: "FROZEN",
    },
    {
      label: "closed",
      snap: { ...snapshot, phase: "CLOSED", balance: "0" },
      reqEpoch: "1",
      expectedGate: "CLOSED",
    },
    {
      label: "epoch-mismatch",
      snap: { ...snapshot, phase: "ACTIVE", epoch: "1" },
      reqEpoch: "2",
      expectedGate: "OPEN",
    },
  ];

  for (const item of nonOpenCases) {
    const dbCase = openLedgerDatabase(":memory:", manifest);
    try {
      const gateway = createGateway({
        manifest,
        db: dbCase,
        readSnapshot: constantSnapshotReader([item.snap]),
      });
      const reqId = `not-open-${item.label}`;
      await assertGatewayError(
        gateway.reserve({
          ...reservation,
          requestId: reqId,
          epoch: item.reqEpoch,
          limit: "1000",
        }),
        "NOT_OPEN",
      );
      await assertGatewayError(gateway.lookup(reqId), "NOT_OPEN");
      const acc = await gateway.account(snapshot.user);
      assert.equal(acc.gate, item.expectedGate);
      if (item.expectedGate !== "OPEN") {
        assert.equal(acc.available, null);
      }
    } finally {
      closeLedgerDatabase(dbCase);
    }
  }

  // 3) 同号不同参数并发：恰好一笔成功，另一笔 CONFLICT。
  const dbRace = openLedgerDatabase(":memory:", manifest);
  try {
    const gateway = createGateway({
      manifest,
      db: dbRace,
      readSnapshot: constantSnapshotReader([snapshot], 10),
    });
    const req1: Reservation = { ...reservation, limit: "6000" };
    const req2: Reservation = { ...reservation, limit: "5000" };
    const settled = await Promise.allSettled([gateway.reserve(req1), gateway.reserve(req2)]);
    const ok = settled.filter((s) => s.status === "fulfilled");
    const err = settled.filter((s) => s.status === "rejected");
    assert.equal(ok.length, 1);
    assert.equal(err.length, 1);
    assert.ok(err[0]!.reason instanceof GatewayError);
    assert.equal(err[0]!.reason.code, "CONFLICT");
  } finally {
    closeLedgerDatabase(dbRace);
  }
});

test("C 第一批 | 断网后仅收到旧区块保持 UNAVAILABLE，核实最新区块后同号可重试", async () => {
  const { manifest, snapshot, reservation } = sample();
  const block5: Snapshot = { ...snapshot, blockNumber: "5" };
  const block2: Snapshot = { ...snapshot, blockNumber: "2" };
  const block6: Snapshot = { ...snapshot, blockNumber: "6" };
  const req: Reservation = { ...reservation, limit: "1000" };

  let current: Snapshot | Error = block5;
  const db = openLedgerDatabase(":memory:", manifest);
  try {
    const gateway = createGateway({
      manifest,
      db,
      readSnapshot: async () => {
        if (current instanceof Error) {
          throw current;
        }
        return structuredClone(current);
      },
    });

    assert.equal((await gateway.account(snapshot.user)).blockNumber, "5");

    // 断网后状态变为 UNAVAILABLE。
    current = new Error("offline");
    const offlineAcc = await gateway.account(snapshot.user);
    assert.equal(offlineAcc.gate, "UNAVAILABLE");
    assert.equal(offlineAcc.available, null);

    // 仅读到旧区块 2 时，新预留返回 CHAIN_UNAVAILABLE 且不写永久拒绝，账户仍为 UNAVAILABLE。
    current = block2;
    await assertGatewayError(gateway.reserve(req), "CHAIN_UNAVAILABLE");
    await assertGatewayError(gateway.lookup(req.requestId), "NOT_FOUND");
    const staleAcc = await gateway.account(snapshot.user);
    assert.equal(staleAcc.blockNumber, "5");
    assert.equal(staleAcc.gate, "UNAVAILABLE");
    assert.equal(staleAcc.available, null);

    // 重新核实到更高区块 6 后恢复接单，原编号可成功重试。
    current = block6;
    const receipt = await gateway.reserve(req);
    assert.deepEqual(receipt, { requestId: req.requestId, status: "RESERVED", digest: null });
    const recovered = await gateway.account(snapshot.user);
    assert.equal(recovered.blockNumber, "6");
    assert.equal(recovered.gate, "OPEN");
    assert.equal(recovered.reserved, "1000");
    assert.equal(recovered.available, "9000");
  } finally {
    closeLedgerDatabase(db);
  }
});

test("C 第一批 | 同轮状态回退、会话密钥变更与冻结截止变更均拒绝覆写并停单", async () => {
  const { manifest, snapshot, reservation } = sample();
  const block5: Snapshot = { ...snapshot, blockNumber: "5" };
  const block6: Snapshot = { ...snapshot, blockNumber: "6" };
  const req: Reservation = { ...reservation, limit: "100" };

  const anomalyCases: Array<{
    name: string;
    before: Snapshot;
    after: Snapshot;
    expectedReason: string;
  }> = [
    {
      name: "frozen-to-active",
      before: { ...block5, phase: "FROZEN", deadline: "1700086400" },
      after: block6,
      expectedReason: "PHASE_REGRESSION",
    },
    {
      name: "closed-to-active",
      before: { ...block5, phase: "CLOSED", balance: "0" },
      after: block6,
      expectedReason: "PHASE_REGRESSION",
    },
    {
      name: "closed-to-frozen",
      before: { ...block5, phase: "CLOSED", balance: "0" },
      after: { ...block6, phase: "FROZEN", deadline: "1700086400" },
      expectedReason: "PHASE_REGRESSION",
    },
    {
      name: "active-session-changed",
      before: block5,
      after: { ...block6, session: manifest.providerB },
      expectedReason: "SESSION_CHANGED",
    },
    {
      name: "frozen-deadline-changed",
      before: { ...block5, phase: "FROZEN", deadline: "1700086400" },
      after: { ...block6, phase: "FROZEN", deadline: "1700099999" },
      expectedReason: "DEADLINE_CHANGED",
    },
  ];

  for (const item of anomalyCases) {
    const db = openLedgerDatabase(":memory:", manifest);
    try {
      let current = item.before;
      const gateway = createGateway({
        manifest,
        db,
        readSnapshot: async () => structuredClone(current),
      });

      const initial = await gateway.account(snapshot.user);
      assert.equal(initial.phase, item.before.phase);

      current = item.after;
      await assertGatewayError(gateway.reserve(req), "NOT_OPEN");

      const resCount = (db.prepare("SELECT COUNT(*) AS c FROM reservation").get() as { c: number }).c;
      assert.equal(resCount, 0, item.name);

      const stored = db
        .prepare("SELECT phase, session, deadline, block_number FROM account_snapshot WHERE user = ?")
        .get(snapshot.user.toLowerCase()) as {
        phase: string;
        session: string;
        deadline: string;
        block_number: string;
      };
      assert.equal(stored.phase, item.before.phase, item.name);
      assert.equal(stored.session, item.before.session.toLowerCase(), item.name);
      assert.equal(stored.deadline, item.before.deadline, item.name);
      assert.equal(stored.block_number, "5", item.name);

      const control = db
        .prepare("SELECT pause_reason FROM account_control WHERE user = ? AND epoch = ?")
        .get(snapshot.user.toLowerCase(), item.before.epoch) as { pause_reason: string | null };
      assert.equal(control.pause_reason, item.expectedReason, item.name);

      // 即使后续回到原快照内容，同轮因已记录核账暂停原因仍保持停单。
      current = { ...item.before, blockNumber: "7" };
      const afterAcc = await gateway.account(snapshot.user);
      assert.notEqual(afterAcc.gate, "OPEN", item.name);
      assert.equal(afterAcc.available, null, item.name);
    } finally {
      closeLedgerDatabase(db);
    }
  }
});
