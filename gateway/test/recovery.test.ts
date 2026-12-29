import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GatewayError } from "../../protocol/http.ts";
import type { Reservation, Snapshot, SnapshotReader } from "../../protocol/v1.ts";
import { sample } from "../../testing/sample.ts";
import {
  DeploymentMismatchError,
  closeLedgerDatabase,
  openLedgerDatabase,
} from "../db.ts";
import { createGateway } from "../gateway.ts";

function snapshotReader(snapshot: Snapshot): SnapshotReader {
  return async (user) => {
    if (user.toLowerCase() !== snapshot.user.toLowerCase()) {
      throw new Error("wrong user");
    }
    return structuredClone(snapshot);
  };
}

test("C 第一批 | 双连接 SQLite 锁冲突返回 RETRY，释放锁后同号重试成功且无永久拒绝", async () => {
  const { manifest, snapshot, reservation } = sample();
  const dir = mkdtempSync(join(tmpdir(), "gateway-lock-"));
  const dbPath = join(dir, "ledger.sqlite");

  let db1: DatabaseSync | undefined;
  let db2: DatabaseSync | undefined;
  try {
    // 连接一完成建库与部署初始化。
    db1 = openLedgerDatabase(dbPath, manifest);
    // 连接二指向同一临时文件，配置短超时。
    db2 = openLedgerDatabase(dbPath, manifest, { busyTimeoutMs: 40 });
    const gateway2 = createGateway({
      manifest,
      db: db2,
      readSnapshot: snapshotReader(snapshot),
      busyTimeoutMs: 40,
    });

    // 连接一显式持有写锁。
    db1.exec("BEGIN IMMEDIATE");
    let lockHeld = true;
    try {
      await assert.rejects(
        gateway2.reserve(reservation),
        (err: unknown) => err instanceof GatewayError && err.code === "RETRY",
      );
    } finally {
      if (lockHeld && db1.isTransaction) {
        db1.exec("ROLLBACK");
        lockHeld = false;
      }
    }

    // 核对锁冲突未写入最终拒绝表，也未写入预留表。
    const rejCountBefore = (
      db2.prepare("SELECT COUNT(*) AS count FROM rejected_request").get() as { count: number }
    ).count;
    assert.equal(rejCountBefore, 0);
    await assert.rejects(
      gateway2.lookup(reservation.requestId),
      (err: unknown) => err instanceof GatewayError && err.code === "NOT_FOUND",
    );

    // 释放锁后使用原编号重试，应恰好成功一次。
    const receipt = await gateway2.reserve(reservation);
    assert.deepEqual(receipt, {
      requestId: reservation.requestId,
      status: "RESERVED",
      digest: null,
    });

    const acc = await gateway2.account(snapshot.user);
    assert.equal(acc.reserved, "6000");
    assert.equal(acc.available, "4000");
    assert.equal(acc.gate, "OPEN");

    const rejCountAfter = (
      db2.prepare("SELECT COUNT(*) AS count FROM rejected_request").get() as { count: number }
    ).count;
    assert.equal(rejCountAfter, 0);
  } finally {
    if (db2) closeLedgerDatabase(db2);
    if (db1) closeLedgerDatabase(db1);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C 第一批 | 重启恢复原预留与最终拒绝，部署身份错配拒启且不改动原库", async () => {
  const { manifest, snapshot, reservation } = sample();
  const rejectedReq: Reservation = {
    requestId: "v1-b-002",
    user: snapshot.user,
    epoch: snapshot.epoch,
    provider: manifest.providerB,
    limit: "6000",
  };

  const dir = mkdtempSync(join(tmpdir(), "gateway-restart-"));
  const dbPath = join(dir, "ledger.sqlite");

  try {
    // 第一次运行：写入一笔成功预留和一笔 NO_BUDGET 最终拒绝后关闭数据库。
    const db1 = openLedgerDatabase(dbPath, manifest);
    try {
      const gw1 = createGateway({
        manifest,
        db: db1,
        readSnapshot: snapshotReader(snapshot),
      });
      const r1 = await gw1.reserve(reservation);
      assert.deepEqual(r1, { requestId: "v1-a-001", status: "RESERVED", digest: null });
      await assert.rejects(
        gw1.reserve(rejectedReq),
        (err: unknown) => err instanceof GatewayError && err.code === "NO_BUDGET",
      );
    } finally {
      closeLedgerDatabase(db1);
    }

    // 重启：按相同部署身份重开同一文件并同步快照，原订单与最终拒绝均可恢复，额度不变。
    const db2 = openLedgerDatabase(dbPath, manifest);
    try {
      const gw2 = createGateway({
        manifest,
        db: db2,
        readSnapshot: snapshotReader(snapshot),
      });

      const acc = await gw2.account(snapshot.user);
      assert.equal(acc.reserved, "6000");
      assert.equal(acc.available, "4000");
      assert.equal(acc.gate, "OPEN");

      assert.deepEqual(await gw2.lookup("v1-a-001"), {
        requestId: "v1-a-001",
        status: "RESERVED",
        digest: null,
      });
      assert.deepEqual(await gw2.reserve(reservation), {
        requestId: "v1-a-001",
        status: "RESERVED",
        digest: null,
      });

      await assert.rejects(
        gw2.lookup("v1-b-002"),
        (err: unknown) => err instanceof GatewayError && err.code === "NO_BUDGET",
      );
      await assert.rejects(
        gw2.reserve(rejectedReq),
        (err: unknown) => err instanceof GatewayError && err.code === "NO_BUDGET",
      );
    } finally {
      closeLedgerDatabase(db2);
    }

    // 分别篡改 runId、chainId、vault 和商家顺序，均应拒绝启动且不清空原库。
    assert.throws(
      () => openLedgerDatabase(dbPath, { ...manifest, runId: "other-run-001" }),
      DeploymentMismatchError,
    );
    assert.throws(
      () => openLedgerDatabase(dbPath, { ...manifest, chainId: "1" }),
      DeploymentMismatchError,
    );
    assert.throws(
      () =>
        openLedgerDatabase(dbPath, {
          ...manifest,
          vault: "0x1111111111111111111111111111111111111111",
        }),
      DeploymentMismatchError,
    );
    assert.throws(
      () =>
        openLedgerDatabase(dbPath, {
          ...manifest,
          providerA: manifest.providerB,
          providerB: manifest.providerA,
        }),
      DeploymentMismatchError,
    );

    // 再次以原身份打开，确认错配尝试未破坏任何已有数据。
    const db3 = openLedgerDatabase(dbPath, manifest);
    try {
      const gw3 = createGateway({
        manifest,
        db: db3,
        readSnapshot: snapshotReader(snapshot),
      });
      assert.deepEqual(await gw3.lookup("v1-a-001"), {
        requestId: "v1-a-001",
        status: "RESERVED",
        digest: null,
      });
      await assert.rejects(
        gw3.lookup("v1-b-002"),
        (err: unknown) => err instanceof GatewayError && err.code === "NO_BUDGET",
      );
      const acc = await gw3.account(snapshot.user);
      assert.equal(acc.reserved, "6000");
      assert.equal(acc.available, "4000");
    } finally {
      closeLedgerDatabase(db3);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C 第一批 | schema_version 不匹配时拒绝启动且保留原库", async () => {
  const { manifest, snapshot, reservation } = sample();
  const dir = mkdtempSync(join(tmpdir(), "gateway-schema-"));
  const dbPath = join(dir, "ledger.sqlite");

  try {
    const db1 = openLedgerDatabase(dbPath, manifest);
    try {
      const gw1 = createGateway({
        manifest,
        db: db1,
        readSnapshot: snapshotReader(snapshot),
      });
      await gw1.reserve(reservation);
      db1.prepare("UPDATE deployment SET schema_version = 2 WHERE id = 1").run();
    } finally {
      closeLedgerDatabase(db1);
    }

    assert.throws(() => openLedgerDatabase(dbPath, manifest), DeploymentMismatchError);

    // 验证原表记录未被清空。
    const raw = new DatabaseSync(dbPath);
    try {
      const count = (raw.prepare("SELECT COUNT(*) AS c FROM reservation").get() as { c: number }).c;
      assert.equal(count, 1);
    } finally {
      closeLedgerDatabase(raw);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C 第一批 | 已有数据库缺失关键表或唯一索引时拒启，绝不重建空表导致额度丢失", async () => {
  const { manifest, snapshot, reservation } = sample();

  // 1) 缺失 reservation 表时，openLedgerDatabase 与 createGateway 均报错且不重建空表。
  const dirMissingTable = mkdtempSync(join(tmpdir(), "gateway-corrupt-table-"));
  const dbPath1 = join(dirMissingTable, "ledger.sqlite");
  try {
    const db1 = openLedgerDatabase(dbPath1, manifest);
    try {
      const gw1 = createGateway({
        manifest,
        db: db1,
        readSnapshot: snapshotReader(snapshot),
      });
      await gw1.reserve(reservation);
      db1.exec("DROP TABLE reservation");
    } finally {
      closeLedgerDatabase(db1);
    }

    assert.throws(
      () => openLedgerDatabase(dbPath1, manifest),
      (err: unknown) =>
        err instanceof DeploymentMismatchError && /incomplete.*missing.*reservation/i.test(err.message),
    );

    const raw = new DatabaseSync(dbPath1);
    try {
      assert.throws(
        () => createGateway({ manifest, db: raw, readSnapshot: snapshotReader(snapshot) }),
        (err: unknown) =>
          err instanceof DeploymentMismatchError && /incomplete.*missing.*reservation/i.test(err.message),
      );
      // 确认没有自动重建空的 reservation 表。
      const tableRow = raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'reservation'")
        .get();
      assert.equal(tableRow, undefined);
    } finally {
      closeLedgerDatabase(raw);
    }
  } finally {
    rmSync(dirMissingTable, { recursive: true, force: true });
  }

  // 2) 缺失关键唯一索引 idx_reservation_inflight 时同样拒绝启动。
  const dirMissingIdx = mkdtempSync(join(tmpdir(), "gateway-corrupt-idx-"));
  const dbPath2 = join(dirMissingIdx, "ledger.sqlite");
  try {
    const db2 = openLedgerDatabase(dbPath2, manifest);
    try {
      db2.exec("DROP INDEX idx_reservation_inflight");
    } finally {
      closeLedgerDatabase(db2);
    }

    assert.throws(
      () => openLedgerDatabase(dbPath2, manifest),
      (err: unknown) =>
        err instanceof DeploymentMismatchError &&
        /incomplete.*missing.*idx_reservation_inflight/i.test(err.message),
    );
  } finally {
    rmSync(dirMissingIdx, { recursive: true, force: true });
  }
});
