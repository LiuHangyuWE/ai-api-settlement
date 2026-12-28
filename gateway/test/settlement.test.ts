import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet } from "ethers";
import Fastify from "fastify";
import { GatewayError, mountGateway, type Code } from "../../protocol/http.ts";
import { domain, voucherDigest, voucherTypes } from "../../protocol/typed.ts";
import type { Gateway, Snapshot } from "../../protocol/v1.ts";
import { sample } from "../../testing/sample.ts";
import { DeploymentMismatchError, openLedgerDatabase } from "../db.ts";
import { createGateway } from "../gateway.ts";

const { manifest, snapshot, reservation: a, a45, a50, b15, confirmed, close } = sample();
const { user, epoch, requestId: id } = a;
const b = { ...a, provider: manifest.providerB, requestId: "v1-b-001", limit: "2000" };
const pay45 = { fee: "4500", ticket: a45 };
const pay15 = { fee: "1500", ticket: b15 };
const errorCode = (code: Code) => (e: unknown) => e instanceof GatewayError && e.code === code;

// 唯一替身是链快照。重启关闭原连接，复用同一个临时文件。
function setup(t: TestContext, options: { file?: boolean; session?: string } = {}) {
  const folder = options.file ? mkdtempSync(join(tmpdir(), "gateway-confirm-")) : null;
  const file = folder ? join(folder, "ledger.sqlite") : ":memory:";
  const deployment = { ...manifest, session: options.session ?? manifest.session };
  let current: Snapshot | Error = { ...snapshot, session: deployment.session };
  let db = new DatabaseSync(file);
  t.after(() => {
    if (db.isOpen) db.close();
    if (folder) rmSync(folder, { recursive: true, force: true });
  });
  function open(): Gateway {
    return createGateway({
      manifest: deployment,
      db,
      readSnapshot: async (address) => {
        assert.equal(address.toLowerCase(), user.toLowerCase());
        if (current instanceof Error) throw current;
        return structuredClone(current);
      },
    });
  }
  return {
    api: open(),
    db,
    file,
    set(next: Snapshot | Error) {
      current = next;
    },
    restart() {
      assert.ok(folder);
      db.close();
      db = new DatabaseSync(file);
      return open();
    },
  };
}

test("C S1 | 两家预留结果都返回后，才给胜方签票并登记实耗", async (t) => {
  const wallet = Wallet.createRandom();
  const { api } = setup(t, { session: wallet.address });
  const requests = [a, { ...b, limit: "6000" }];
  const results = await Promise.allSettled(requests.map((req) => api.reserve(req)));
  const win = results.findIndex((result) => result.status === "fulfilled");
  assert.notEqual(win, -1);
  const winner = requests[win]!;
  const loser = results[1 - win]!;
  assert.ok(loser.status === "rejected" && errorCode("NO_BUDGET")(loser.reason));
  assert.deepEqual(results[win], {
    status: "fulfilled",
    value: { requestId: winner.requestId, status: "RESERVED", digest: null },
  });
  const before = await api.account(user);
  assert.deepEqual([before.reserved, before.available], ["6000", "4000"]);

  const voucher = { ...a45.voucher, provider: winner.provider };
  const sign = (chainId: string) =>
    wallet.signTypedData(domain({ ...manifest, chainId }), voucherTypes, voucher);
  const wrongDomain = await sign("1");
  await assert.rejects(
    api.confirm(winner.requestId, {
      fee: "4500",
      ticket: { voucher, signature: wrongDomain },
    }),
    errorCode("BAD_TICKET"),
  );
  const signature = await sign(manifest.chainId);
  const result = await api.confirm(winner.requestId, {
    fee: "4500",
    ticket: { voucher, signature },
  });
  assert.deepEqual(result, {
    requestId: winner.requestId,
    status: "CONFIRMED",
    digest: voucherDigest(manifest, voucher),
  });
  const after = await api.account(user);
  assert.deepEqual([after.balance, after.reserved, after.available], ["10000", "0", "5500"]);
  assert.deepEqual([after.registeredA, after.registeredB], win === 0 ? ["4500", "0"] : ["0", "4500"]);
  t.diagnostic(
    JSON.stringify({
      mode: "fixture",
      accepted: winner.requestId,
      rejected: requests[1 - win]!.requestId,
      code: loser.reason.code,
      available: [before.available, after.available],
    }),
  );
});

test("C X1/X7 | 六条 HTTP 路由覆盖 400/404/409/422/503 全状态码与幂等关账", async (t) => {
  const { api, set } = setup(t);
  const server = Fastify();
  t.after(async () => {
    await server.close();
  });
  mountGateway(server, api);
  const path = "/reservations/" + id;
  const account = "/accounts/" + user;
  const confirm = path + "/confirm";

  async function send(url: string, payload?: object, expected = 200, code?: Code) {
    const res = await server.inject({ method: payload ? "POST" : "GET", url, payload });
    assert.equal(res.statusCode, expected, url + " " + res.body);
    const body = res.json();
    if (code) {
      assert.equal(body.code, code);
      assert.equal(typeof body.message, "string");
    }
    return body;
  }

  await send(path, undefined, 404, "NOT_FOUND");
  await send(confirm, { ...pay45, fee: "0" }, 400, "INVALID");
  await send("/reservations", a);
  await send("/reservations", { ...a, requestId: "busy", limit: "1" }, 409, "BUSY");
  await send("/reservations", { ...b, limit: "6000" }, 409, "NO_BUDGET");
  await send(path + "/refuse", { reason: "OTHER" }, 400, "INVALID");
  await send(account + "/prepare-close", { epoch: 1 }, 400, "INVALID");
  for (const fee of ["0", "04500", "6001", 4500]) {
    await send(confirm, { ...pay45, fee }, 400, "INVALID");
  }
  for (const invalid of [
    { ...pay45, fee: "4499" },
    { fee: "5000", ticket: a50 },
    pay15,
    { ...pay45, ticket: { ...a45, signature: b15.signature } },
  ]) {
    await send(confirm, invalid, 422, "BAD_TICKET");
  }
  assert.equal((await send(account)).available, "4000");
  assert.equal((await send(path + "/refuse", { reason: "TIMEOUT" })).status, "AWAITING_SIGNATURE");
  await send("/reservations", { ...b, requestId: "paused" }, 409, "NOT_OPEN");
  set(new Error("offline"));
  await send(confirm, pay45, 503, "CHAIN_UNAVAILABLE");
  assert.equal((await send(path)).status, "AWAITING_SIGNATURE");
  set(snapshot);
  assert.deepEqual(await send(confirm, pay45), confirmed);
  assert.deepEqual(await send(path), confirmed);
  assert.deepEqual(await send("/reservations", a), confirmed);
  await send(confirm, { ...pay45, fee: "4501" }, 409, "CONFLICT");
  await send(confirm, { fee: "500", ticket: a50 }, 409, "CONFLICT");
  await send(confirm, { ...pay45, ticket: { ...a45, signature: b15.signature } }, 409, "CONFLICT");
  assert.equal((await send(account)).available, "5500");
  const ready = await send(account + "/prepare-close", { epoch });
  assert.equal(ready.status, "READY");
  assert.deepEqual([ready.list.totalA, ready.list.totalB], ["4500", "0"]);
  assert.equal((await send(account)).gate, "CLOSING");

  // 独立验证 HTTP 503 RETRY（SQLite 锁冲突映射为 503 RETRY，释放后同号返回 200）。
  const lockDir = mkdtempSync(join(tmpdir(), "gateway-http-retry-"));
  const lockFile = join(lockDir, "ledger.sqlite");
  const holder = openLedgerDatabase(lockFile, manifest);
  const contender = openLedgerDatabase(lockFile, manifest, { busyTimeoutMs: 40 });
  const retryServer = Fastify();
  t.after(async () => {
    await retryServer.close();
    if (contender.isOpen) contender.close();
    if (holder.isOpen) holder.close();
    rmSync(lockDir, { recursive: true, force: true });
  });
  mountGateway(
    retryServer,
    createGateway({
      manifest,
      db: contender,
      busyTimeoutMs: 40,
      readSnapshot: async () => structuredClone(snapshot),
    }),
  );
  holder.exec("BEGIN IMMEDIATE");
  try {
    const busyRes = await retryServer.inject({
      method: "POST",
      url: "/reservations",
      payload: a,
    });
    assert.equal(busyRes.statusCode, 503);
    assert.equal(busyRes.json().code, "RETRY");
  } finally {
    if (holder.isTransaction) holder.exec("ROLLBACK");
  }
  const okRes = await retryServer.inject({
    method: "POST",
    url: "/reservations",
    payload: a,
  });
  assert.equal(okRes.statusCode, 200);
  assert.deepEqual(okRes.json(), { requestId: id, status: "RESERVED", digest: null });
});

test("C S3/X2 | 登记 5000 后依次同步 4500 和 5000，旧快照与重复确认都不回退", async (t) => {
  const { api, set } = setup(t);
  await api.reserve(a);
  assert.deepEqual(await api.confirm(id, pay45), confirmed);
  await api.reserve({ ...a, requestId: "a2", limit: "500" });
  const second = await api.confirm("a2", { fee: "500", ticket: a50 });
  assert.equal(second.digest, voucherDigest(manifest, a50.voucher));
  const partial = { ...snapshot, blockNumber: "3", balance: "5500", settledA: "4500" };
  const full = { ...snapshot, blockNumber: "4", balance: "5000", settledA: "5000" };
  for (const state of [snapshot, partial, full]) {
    set(state);
    const view = await api.account(user);
    assert.deepEqual(
      [view.balance, view.settledA, view.registeredA, view.reserved, view.available],
      [state.balance, state.settledA, "5000", "0", "5000"],
    );
    assert.deepEqual(await api.confirm(id, pay45), confirmed);
  }
  set(partial);
  const stale = await api.account(user);
  assert.deepEqual(
    [stale.blockNumber, stale.settledA, stale.registeredA, stale.gate, stale.available],
    ["4", "5000", "5000", "UNAVAILABLE", null],
  );
  set(full);
  const recovered = await api.account(user);
  assert.equal(recovered.gate, "OPEN");
  assert.equal(recovered.available, "5000");
});

test("C X7 | 两家拒签先后补签，最后一笔完成前不开放，已确认不能退回", async (t) => {
  const { api } = setup(t);
  await api.reserve(a);
  await api.reserve(b);
  for (const req of [a, b, a]) {
    const result = await api.refuse(req.requestId, { reason: "DECLINED" });
    assert.deepEqual(result, {
      requestId: req.requestId,
      status: "AWAITING_SIGNATURE",
      digest: null,
    });
  }
  await assert.rejects(api.refuse(id, { reason: "TIMEOUT" }), errorCode("CONFLICT"));
  const held = await api.account(user);
  assert.deepEqual([held.gate, held.reserved, held.available], ["PAUSED", "8000", null]);
  await api.confirm(id, pay45);
  await assert.rejects(api.refuse(id, { reason: "TIMEOUT" }), errorCode("CONFLICT"));
  assert.deepEqual(await api.lookup(id), confirmed);
  const partial = await api.account(user);
  assert.deepEqual([partial.gate, partial.reserved, partial.available], ["PAUSED", "2000", null]);
  await assert.rejects(api.reserve({ ...a, requestId: "a2" }), errorCode("NOT_OPEN"));
  await api.confirm(b.requestId, pay15);
  const reopened = await api.account(user);
  assert.deepEqual([reopened.gate, reopened.reserved, reopened.available], ["OPEN", "0", "4000"]);
});

test("C X1/X7 | 拒签、关账和丢失登记回复分别重启，补签后仍停单且清单不重算", async (t) => {
  const f = setup(t, { file: true });
  let api = f.api;
  await api.reserve(a);
  await api.confirm(id, pay45);
  await api.reserve({ ...a, requestId: "a2", limit: "500" });
  await api.confirm("a2", { fee: "500", ticket: a50 });
  await api.reserve(b);
  await api.refuse(b.requestId, { reason: "TIMEOUT" });
  api = f.restart();
  assert.equal((await api.account(user)).gate, "PAUSED");
  const waiting = { status: "WAITING", pendingIds: [b.requestId] };
  assert.deepEqual(await api.prepareClose(user, epoch), waiting);
  api = f.restart();
  assert.equal((await api.account(user)).gate, "CLOSING");
  assert.deepEqual(await api.prepareClose(user, epoch), waiting);
  await api.confirm(b.requestId, pay15);
  api = f.restart();
  f.set(new Error("offline"));
  const receipt = {
    requestId: b.requestId,
    status: "CONFIRMED",
    digest: voucherDigest(manifest, b15.voucher),
  };
  assert.deepEqual(await api.lookup(b.requestId), receipt);
  assert.deepEqual(await api.confirm(b.requestId, pay15), receipt);
  f.set(snapshot);
  const closed = await api.account(user);
  assert.deepEqual(
    [closed.gate, closed.available, closed.registeredA, closed.registeredB, closed.reserved],
    ["CLOSING", null, "5000", "1500", "0"],
  );
  await assert.rejects(api.reserve({ ...b, requestId: "after-close" }), errorCode("NOT_OPEN"));
  const ready = await api.prepareClose(user, epoch);
  assert.ok(ready.status === "READY");
  const { user: owner, providerA, providerB } = close.list;
  assert.deepEqual(ready.list, {
    ...close.list,
    user: owner.toLowerCase(),
    providerA: providerA.toLowerCase(),
    providerB: providerB.toLowerCase(),
  });
  assert.deepEqual(await api.prepareClose(user, epoch), ready);
});

test("C X7 | 冻结后不能补签，清退后过期，旧轮请求不能占用新余额", async (t) => {
  const { api, set } = setup(t);
  await api.reserve(a);
  await api.refuse(id, { reason: "DECLINED" });
  set({ ...snapshot, phase: "FROZEN", blockNumber: "3", deadline: "1700086400" });
  await assert.rejects(api.confirm(id, pay45), errorCode("NOT_OPEN"));
  const frozen = await api.account(user);
  assert.deepEqual([frozen.gate, frozen.registeredA, frozen.reserved], ["FROZEN", "0", "6000"]);
  set({ ...snapshot, phase: "CLOSED", blockNumber: "4", balance: "0" });
  const closed = await api.account(user);
  assert.deepEqual([closed.gate, closed.reserved], ["CLOSED", "0"]);
  assert.deepEqual(await api.lookup(id), { requestId: id, status: "EXPIRED", digest: null });
  set({ ...snapshot, epoch: "2", blockNumber: "5" });
  assert.equal((await api.account(user)).available, "10000");
  await assert.rejects(api.confirm(id, pay45), errorCode("NOT_OPEN"));
});

test("C X8 | 水位超登记或可用为负时禁止继续登记与生成关账清单", async (t) => {
  // 1) 水位超本地登记，即使已进入 CLOSING，既不能确认新票也不能生成 READY 清单。
  const { api, set } = setup(t);
  await api.reserve(a);
  await api.prepareClose(user, epoch);
  set({ ...snapshot, blockNumber: "3", settledB: "1", balance: "9999" });
  await assert.rejects(api.confirm(id, pay45), errorCode("NOT_OPEN"));
  await assert.rejects(api.prepareClose(user, epoch), errorCode("NOT_OPEN"));
  const view = await api.account(user);
  assert.deepEqual([view.gate, view.available, view.registeredA, view.reserved], ["CLOSING", null, "0", "6000"]);
  assert.equal((await api.lookup(id)).status, "RESERVED");

  // 2) 可用额度为负时，同样禁止确认登记与生成可签清单，且失败的 prepareClose 不得误置 CLOSING。
  const neg = setup(t);
  await neg.api.reserve(a);
  neg.set({ ...snapshot, blockNumber: "3", balance: "5000" });
  await assert.rejects(neg.api.confirm(id, pay45), errorCode("NOT_OPEN"));
  await assert.rejects(neg.api.prepareClose(user, epoch), errorCode("NOT_OPEN"));
  const negView = await neg.api.account(user);
  assert.equal(negView.available, null);
  assert.equal(negView.gate, "PAUSED");
});

test("C 自检回归 | 链上已冻结或清退时拒签必须同步并拒绝、断网 prepareClose 不误置关账、v=00 签名拒收与乱序并发读取不误败", async (t) => {
  // 1) 断网时调用 prepareClose 返回 503 CHAIN_UNAVAILABLE，恢复后账户不应被误锁为 CLOSING。
  const g1 = setup(t);
  await g1.api.account(user);
  g1.set(new Error("offline"));
  await assert.rejects(g1.api.prepareClose(user, epoch), errorCode("CHAIN_UNAVAILABLE"));
  g1.set(snapshot);
  assert.equal((await g1.api.account(user)).gate, "OPEN");

  // 2) 链上已清退（尚未调 account）时直接调 refuse，必须同步快照将订单置为 EXPIRED 并返回 NOT_OPEN。
  const g2 = setup(t);
  await g2.api.reserve(a);
  g2.set({ ...snapshot, blockNumber: "3", phase: "CLOSED", balance: "0" });
  await assert.rejects(g2.api.refuse(id, { reason: "DECLINED" }), errorCode("NOT_OPEN"));
  assert.deepEqual(await g2.api.lookup(id), { requestId: id, status: "EXPIRED", digest: null });

  // 已处于 AWAITING_SIGNATURE 的原样重复通知，在断网时仍幂等返回。
  const g3 = setup(t);
  await g3.api.reserve(a);
  await g3.api.refuse(id, { reason: "TIMEOUT" });
  g3.set(new Error("offline"));
  assert.deepEqual(await g3.api.refuse(id, { reason: "TIMEOUT" }), {
    requestId: id,
    status: "AWAITING_SIGNATURE",
    digest: null,
  });

  // 3) 链上 OpenZeppelin ECDSA.recover 不接受 v=00/01，网关验签必须同样拒收为 BAD_TICKET。
  const g4 = setup(t);
  await g4.api.reserve(a);
  const vZeroSig = a45.signature.slice(0, -2) + "00";
  await assert.rejects(
    g4.api.confirm(id, { fee: "4500", ticket: { voucher: a45.voucher, signature: vZeroSig } }),
    errorCode("BAD_TICKET"),
  );

  // 4) 同一用户两笔并发读取快照，若新块先提交、在途旧块后返回，不覆盖新块且不误报 CHAIN_UNAVAILABLE。
  const dbRace = new DatabaseSync(":memory:");
  t.after(() => {
    if (dbRace.isOpen) dbRace.close();
  });
  let seq = 0;
  const raceApi = createGateway({
    manifest,
    db: dbRace,
    readSnapshot: async () => {
      seq += 1;
      if (seq === 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return structuredClone({ ...snapshot, blockNumber: "5" });
      }
      return structuredClone({ ...snapshot, blockNumber: "6" });
    },
  });
  const reqA = { ...a, limit: "3000" };
  const reqB = { ...b, limit: "3000" };
  const [r1, r2] = await Promise.all([raceApi.reserve(reqA), raceApi.reserve(reqB)]);
  assert.equal(r1.status, "RESERVED");
  assert.equal(r2.status, "RESERVED");
  const finalAcc = await raceApi.account(user);
  assert.equal(finalAcc.blockNumber, "6");
  assert.equal(finalAcc.reserved, "6000");
  assert.equal(finalAcc.available, "4000");
});

test("C 事务 | 两表分别注入写入失败，确认回滚后可原样重试；第一批旧库平滑升级", async (t) => {
  const { api, db } = setup(t);
  const initial = await api.reserve(a);
  for (const table of ["reservation", "provider_ledger"]) {
    db.exec(
      "CREATE TEMP TRIGGER fail_update AFTER UPDATE ON " +
        table +
        " BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
    );
    await assert.rejects(api.confirm(id, pay45), /injected failure/);
    db.exec("DROP TRIGGER fail_update");
    assert.equal(db.isTransaction, false);
    assert.deepEqual(await api.lookup(id), initial);
    const view = await api.account(user);
    assert.deepEqual([view.registeredA, view.reserved, view.available], ["0", "6000", "4000"]);
    const row = db
      .prepare("SELECT last_nonce,last_digest FROM provider_ledger WHERE provider = ?")
      .get(a.provider.toLowerCase());
    assert.deepEqual([row?.last_nonce, row?.last_digest], ["0", null]);
  }
  const responses = await Promise.all([api.confirm(id, pay45), api.confirm(id, pay45)]);
  assert.deepEqual(responses, [confirmed, confirmed]);
  assert.equal((await api.account(user)).available, "5500");

  // 模拟第一批尚未增加 signature_hash 列的旧库（无 CONFIRMED 行）可平滑升级；若含损坏的 CONFIRMED 行则拒启。
  const legacyDir = mkdtempSync(join(tmpdir(), "gateway-legacy-"));
  const legacyFile = join(legacyDir, "ledger.sqlite");
  t.after(() => rmSync(legacyDir, { recursive: true, force: true }));
  const raw = new DatabaseSync(legacyFile);
  try {
    raw.exec(`
      CREATE TABLE deployment (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        run_id TEXT NOT NULL, chain_id TEXT NOT NULL, vault TEXT NOT NULL,
        schema_version INTEGER NOT NULL, provider_a TEXT NOT NULL, provider_b TEXT NOT NULL
      );
      CREATE TABLE account_snapshot (
        user TEXT PRIMARY KEY, block_number TEXT NOT NULL, epoch TEXT NOT NULL,
        session TEXT NOT NULL, phase TEXT NOT NULL, deadline TEXT NOT NULL,
        balance TEXT NOT NULL, settled_a TEXT NOT NULL, settled_b TEXT NOT NULL
      );
      CREATE TABLE account_control (
        user TEXT NOT NULL, epoch TEXT NOT NULL, closing INTEGER NOT NULL DEFAULT 0,
        pause_reason TEXT, PRIMARY KEY (user, epoch)
      );
      CREATE TABLE provider_ledger (
        user TEXT NOT NULL, epoch TEXT NOT NULL, provider TEXT NOT NULL,
        last_nonce TEXT NOT NULL, registered_total TEXT NOT NULL, last_digest TEXT,
        PRIMARY KEY (user, epoch, provider)
      );
      CREATE TABLE reservation (
        request_id TEXT PRIMARY KEY, user TEXT NOT NULL, epoch TEXT NOT NULL,
        provider TEXT NOT NULL, limit_amount TEXT NOT NULL, status TEXT NOT NULL,
        fee TEXT, nonce TEXT, cumulative_amount TEXT, digest TEXT, reason TEXT
      );
      CREATE UNIQUE INDEX idx_reservation_inflight ON reservation (user, epoch, provider)
        WHERE status IN ('RESERVED', 'AWAITING_SIGNATURE');
      CREATE UNIQUE INDEX idx_reservation_confirmed_nonce ON reservation (user, epoch, provider, nonce)
        WHERE status = 'CONFIRMED';
      CREATE TABLE rejected_request (
        request_id TEXT PRIMARY KEY, user TEXT NOT NULL, epoch TEXT NOT NULL,
        provider TEXT NOT NULL, limit_amount TEXT NOT NULL, code TEXT NOT NULL
      );
    `);
    raw
      .prepare(
        "INSERT INTO deployment VALUES (1, ?, ?, ?, 1, ?, ?)",
      )
      .run(
        manifest.runId,
        manifest.chainId,
        manifest.vault.toLowerCase(),
        manifest.providerA.toLowerCase(),
        manifest.providerB.toLowerCase(),
      );
  } finally {
    raw.close();
  }

  const upgraded = openLedgerDatabase(legacyFile, manifest);
  try {
    const gw = createGateway({
      manifest,
      db: upgraded,
      readSnapshot: async () => structuredClone(snapshot),
    });
    await gw.reserve(a);
    assert.deepEqual(await gw.confirm(id, pay45), confirmed);
  } finally {
    upgraded.close();
  }

  // 若旧库缺失 signature_hash 却已经存在 CONFIRMED 行，必须拒启不伪造指纹。
  const brokenDir = mkdtempSync(join(tmpdir(), "gateway-legacy-broken-"));
  const brokenFile = join(brokenDir, "ledger.sqlite");
  t.after(() => rmSync(brokenDir, { recursive: true, force: true }));
  const broken = new DatabaseSync(brokenFile);
  try {
    broken.exec(`
      CREATE TABLE deployment (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        run_id TEXT NOT NULL, chain_id TEXT NOT NULL, vault TEXT NOT NULL,
        schema_version INTEGER NOT NULL, provider_a TEXT NOT NULL, provider_b TEXT NOT NULL
      );
      CREATE TABLE account_snapshot (
        user TEXT PRIMARY KEY, block_number TEXT NOT NULL, epoch TEXT NOT NULL,
        session TEXT NOT NULL, phase TEXT NOT NULL, deadline TEXT NOT NULL,
        balance TEXT NOT NULL, settled_a TEXT NOT NULL, settled_b TEXT NOT NULL
      );
      CREATE TABLE account_control (
        user TEXT NOT NULL, epoch TEXT NOT NULL, closing INTEGER NOT NULL DEFAULT 0,
        pause_reason TEXT, PRIMARY KEY (user, epoch)
      );
      CREATE TABLE provider_ledger (
        user TEXT NOT NULL, epoch TEXT NOT NULL, provider TEXT NOT NULL,
        last_nonce TEXT NOT NULL, registered_total TEXT NOT NULL, last_digest TEXT,
        PRIMARY KEY (user, epoch, provider)
      );
      CREATE TABLE reservation (
        request_id TEXT PRIMARY KEY, user TEXT NOT NULL, epoch TEXT NOT NULL,
        provider TEXT NOT NULL, limit_amount TEXT NOT NULL, status TEXT NOT NULL,
        fee TEXT, nonce TEXT, cumulative_amount TEXT, digest TEXT, reason TEXT
      );
      CREATE UNIQUE INDEX idx_reservation_inflight ON reservation (user, epoch, provider)
        WHERE status IN ('RESERVED', 'AWAITING_SIGNATURE');
      CREATE UNIQUE INDEX idx_reservation_confirmed_nonce ON reservation (user, epoch, provider, nonce)
        WHERE status = 'CONFIRMED';
      CREATE TABLE rejected_request (
        request_id TEXT PRIMARY KEY, user TEXT NOT NULL, epoch TEXT NOT NULL,
        provider TEXT NOT NULL, limit_amount TEXT NOT NULL, code TEXT NOT NULL
      );
    `);
    broken
      .prepare("INSERT INTO deployment VALUES (1, ?, ?, ?, 1, ?, ?)")
      .run(
        manifest.runId,
        manifest.chainId,
        manifest.vault.toLowerCase(),
        manifest.providerA.toLowerCase(),
        manifest.providerB.toLowerCase(),
      );
    broken
      .prepare("INSERT INTO reservation VALUES (?, ?, '1', ?, '6000', 'CONFIRMED', '4500', '1', '4500', '0x1', NULL)")
      .run(id, user.toLowerCase(), manifest.providerA.toLowerCase());
  } finally {
    broken.close();
  }
  assert.throws(() => openLedgerDatabase(brokenFile, manifest), DeploymentMismatchError);
});
