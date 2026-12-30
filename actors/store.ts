import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Manifest, UInt } from "../protocol/v1.ts";
import type { CallMode, ProviderKey } from "./validation.ts";
import { ActorError, PROVIDER_KEYS, isRecord, providerAddress } from "./validation.ts";

export const SCHEMA_VERSION = 1;

export type UsageState = "UNSIGNED" | "VERIFYING" | "ACCEPTED";
export type NoticeReason = "DECLINED" | "TIMEOUT";
export type UsageStage =
  | "DELIVERED"
  | "REFUSING"
  | "UNSIGNED"
  | "TICKETED"
  | "ACCEPTED"
  | "EXPIRED"
  | "ANOMALY";

export interface SigningStateRow {
  user: string;
  epoch: string;
  provider: string;
  last_nonce: string;
  cumulative_amount: string;
  pending_id: string | null;
  pending_ticket_json: string | null;
}

export interface RequestParams {
  request_id: string;
  user: string;
  epoch: string;
  provider: string;
  limit_amount: string;
  units: string;
  unit_price: string;
  fee: string;
}

export interface UsageRow extends RequestParams {
  result_json: string;
  state: UsageState;
  stage: UsageStage;
  mode: CallMode;
  error_code: string | null;
  notice_reason: NoticeReason | null;
}

export interface TicketSlotRow {
  user: string;
  epoch: string;
  provider: string;
  accepted_id: string | null;
  accepted_ticket_json: string | null;
  accepted_digest: string | null;
  pending_id: string | null;
  pending_ticket_json: string | null;
  pending_digest: string | null;
}

export type NewUsageRow = Omit<UsageRow, "error_code" | "notice_reason"> & {
  error_code?: string | null;
  notice_reason?: NoticeReason | null;
};

type RequestDecision =
  | { outcome: "OVER_LIMIT"; mode: null }
  | { outcome: "RESERVING" | "RESERVED"; mode: CallMode };
export type RequestDecisionRow = RequestParams & { created_at: string } & (
  RequestDecision | { outcome: "LEGACY_OVER_LIMIT"; mode: null }
);

export const PROVIDER_STORAGE_REVISION = 3;

const CLIENT_SCHEMA = `
CREATE TABLE deployment (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  run_id TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  vault TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  user TEXT NOT NULL,
  provider_a TEXT NOT NULL,
  provider_b TEXT NOT NULL
);
CREATE TABLE signing_state (
  user TEXT NOT NULL,
  epoch TEXT NOT NULL,
  provider TEXT NOT NULL,
  last_nonce TEXT NOT NULL,
  cumulative_amount TEXT NOT NULL,
  pending_id TEXT,
  pending_ticket_json TEXT,
  PRIMARY KEY (user, epoch, provider),
  CHECK (
    (pending_id IS NULL AND pending_ticket_json IS NULL) OR
    (pending_id IS NOT NULL AND pending_ticket_json IS NOT NULL)
  )
);
`;

function providerUsageTable(name: string): string {
  return `
CREATE TABLE ${name} (
  request_id TEXT NOT NULL PRIMARY KEY,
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
  error_code TEXT,
  notice_reason TEXT CHECK (notice_reason IS NULL OR notice_reason IN ('DECLINED', 'TIMEOUT'))
);`;
}

const PROVIDER_SCHEMA = `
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
${providerUsageTable("usage_log")}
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

const REQUEST_SCHEMA = `
CREATE TABLE request_decision (
  request_id TEXT NOT NULL PRIMARY KEY,
  user TEXT NOT NULL,
  epoch TEXT NOT NULL,
  provider TEXT NOT NULL,
  limit_amount TEXT NOT NULL,
  units TEXT NOT NULL,
  unit_price TEXT NOT NULL,
  fee TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('OVER_LIMIT', 'LEGACY_OVER_LIMIT', 'RESERVING', 'RESERVED')),
  created_at TEXT NOT NULL,
  mode TEXT CHECK (mode IN ('SIGN', 'DECLINE', 'DROP_REPLY')),
  CHECK ((outcome IN ('RESERVING', 'RESERVED')) = (mode IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS store_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const CLIENT_TABLES = ["deployment", "signing_state"];
const PROVIDER_TABLES = ["deployment", "usage_log", "ticket_slot", "anomaly_log"];
const USAGE_COLUMNS = [
  "request_id",
  "user",
  "epoch",
  "provider",
  "limit_amount",
  "units",
  "unit_price",
  "fee",
  "result_json",
  "state",
  "stage",
  "mode",
  "error_code",
  "notice_reason"
];

function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    if (value instanceof Promise) {
      throw new Error("SQLite transaction callback must be synchronous");
    }
    db.exec("COMMIT");
    return value;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the original failure.
    }
    throw error;
  }
}

function tableNames(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function requireTables(db: DatabaseSync, required: readonly string[], label: string): void {
  const found = new Set(tableNames(db));
  for (const name of required) {
    if (!found.has(name)) {
      throw new ActorError("INTEGRITY", `${label} is not a compatible schema v1 database (missing ${name})`);
    }
  }
}

function unixSeconds(now = Date.now()): string {
  return Math.floor(now / 1000).toString();
}

function normalizeStoredTimestamp(value: string, label: string): string {
  if (/^(0|[1-9][0-9]*)$/.test(value)) return value;
  if (/^[0-9]+$/.test(value)) return BigInt(value).toString();
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || milliseconds < 0) {
    throw new ActorError("INTEGRITY", `${label} contains an invalid timestamp`);
  }
  return Math.floor(milliseconds / 1000).toString();
}

function tableColumns(db: DatabaseSync, table: string): Array<{ name: string; notnull: number }> {
  return db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
    notnull: number;
  }>;
}

// Called inside the same transaction as creation or migration. Revision 2
// allowed only OVER_LIMIT, so widen its CHECK without losing existing decisions.
function installRequestSchema(db: DatabaseSync): void {
  const upgrading = tableNames(db).includes("request_decision");
  if (upgrading) db.exec("ALTER TABLE request_decision RENAME TO request_decision_v2");
  db.exec(REQUEST_SCHEMA);
  if (upgrading) {
    // Revision 2 never checked for E's reservation before recording OVER_LIMIT.
    const columns = "request_id, user, epoch, provider, limit_amount, units, unit_price, fee, created_at";
    db.exec(`INSERT INTO request_decision (${columns}, outcome)
             SELECT ${columns}, 'LEGACY_OVER_LIMIT' FROM request_decision_v2`);
    db.exec("DROP TABLE request_decision_v2");
  }
  db.prepare(
    `INSERT INTO store_meta (key, value) VALUES ('storage_revision', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(String(PROVIDER_STORAGE_REVISION));
}

function migrateLegacyProviderDatabase(db: DatabaseSync): void {
  const before = tableColumns(db, "usage_log");
  if (before.some((column) => column.name === "request_id" && Number(column.notnull) !== 1)) {
    const nullIds = db
      .prepare("SELECT COUNT(*) AS count FROM usage_log WHERE request_id IS NULL")
      .get() as { count: number };
    if (Number(nullIds.count) !== 0) {
      throw new ActorError("INTEGRITY", "usage_log has NULL request_id values and cannot be migrated");
    }
  }
  const hasNotice = before.some((column) => column.name === "notice_reason");
  const uses = hasNotice ? "notice_reason" : "NULL";
  const columns = USAGE_COLUMNS.join(", ");

  // Rebuilding a table cannot change foreign_keys inside a transaction. Disable the
  // checks only while the new table is created and verified, then restore them.
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    transaction(db, () => {
      db.exec("DROP TABLE IF EXISTS usage_log__migrating");
      db.exec(providerUsageTable("usage_log__migrating"));
      db.exec(
        `INSERT INTO usage_log__migrating (${columns})
         SELECT ${columns.split(", ").map((name) => (name === "notice_reason" ? uses : name)).join(", ")}
         FROM usage_log`
      );
      db.exec("DROP TABLE usage_log");
      db.exec("ALTER TABLE usage_log__migrating RENAME TO usage_log");
      db.exec("CREATE INDEX usage_pair_idx ON usage_log (user, epoch, provider)");

      // Pending DECLINE intent existed before notice_reason was introduced.
      db.exec(
        `UPDATE usage_log
         SET notice_reason = 'DECLINED'
         WHERE stage = 'REFUSING' AND mode = 'DECLINE' AND notice_reason IS NULL`
      );

      // Old result_json predates the immutable limit copy. Backfill it once, from
      // the row before this migration, never again after storage_revision is set.
      const rows = db
        .prepare("SELECT request_id, limit_amount, result_json FROM usage_log")
        .all() as Array<{ request_id: string; limit_amount: string; result_json: string }>;
      const updateEvidence = db.prepare("UPDATE usage_log SET result_json = ? WHERE request_id = ?");
      for (const row of rows) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.result_json);
        } catch {
          continue;
        }
        if (isRecord(parsed) && parsed.limit === undefined) {
          parsed.limit = row.limit_amount;
          updateEvidence.run(JSON.stringify(parsed), row.request_id);
        }
      }

      // The old anomaly writer used ISO strings. Preserve the instant in whole seconds.
      const timestamps = db
        .prepare("SELECT id, created_at FROM anomaly_log")
        .all() as Array<{ id: number; created_at: string }>;
      const updateTimestamp = db.prepare("UPDATE anomaly_log SET created_at = ? WHERE id = ?");
      for (const row of timestamps) {
        updateTimestamp.run(normalizeStoredTimestamp(row.created_at, "anomaly_log.created_at"), row.id);
      }

      installRequestSchema(db);

      const violations = db.prepare("PRAGMA foreign_key_check").all();
      if (violations.length !== 0) {
        throw new ActorError("INTEGRITY", "provider database has foreign key violations after migration");
      }
    });
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

function verifyProviderStorageRevision(db: DatabaseSync, label: string): void {
  const tables = new Set(tableNames(db));
  if (!tables.has("store_meta")) {
    migrateLegacyProviderDatabase(db);
    return;
  }
  const row = db
    .prepare("SELECT value FROM store_meta WHERE key = 'storage_revision'")
    .get() as { value?: string } | undefined;
  if (row?.value === undefined) {
    migrateLegacyProviderDatabase(db);
    return;
  }
  if (row.value !== "2" && row.value !== String(PROVIDER_STORAGE_REVISION)) {
    throw new ActorError("INTEGRITY", `${label} has an unsupported local storage revision`);
  }
  if (!tables.has("request_decision")) {
    throw new ActorError("INTEGRITY", `${label} is missing its request decision table`);
  }
  const columns = tableColumns(db, "usage_log");
  const requestId = columns.find((column) => column.name === "request_id");
  if (requestId === undefined || Number(requestId.notnull) !== 1) {
    throw new ActorError("INTEGRITY", `${label} usage_log.request_id is not NOT NULL`);
  }
  if (row.value === "2") transaction(db, () => installRequestSchema(db));
}

function verifyDeployment(
  db: DatabaseSync,
  manifest: Manifest,
  provider: ProviderKey | null
): void {
  const label = provider === null ? "client.sqlite" : `${provider}.sqlite`;
  const rows = db.prepare("SELECT * FROM deployment").all() as Array<Record<string, unknown>>;
  if (rows.length !== 1) {
    throw new ActorError("INTEGRITY", `${label} has no single deployment identity row`);
  }
  const row = rows[0];
  if (Number(row.schema_version) !== SCHEMA_VERSION) {
    throw new ActorError("INTEGRITY", `${label} has an unsupported schema_version`);
  }
  const expected: Array<[string, string]> = [
    ["run_id", manifest.runId],
    ["chain_id", manifest.chainId],
    ["vault", manifest.vault],
    ["user", manifest.user],
    ["provider_a", manifest.providerA],
    ["provider_b", manifest.providerB]
  ];
  if (provider !== null) expected.push(["provider", providerAddress(manifest, provider)]);
  for (const [column, value] of expected) {
    if (String(row[column]) !== value) {
      throw new ActorError("INTEGRITY", `${label} deployment identity mismatch at ${column}`);
    }
  }
}

function initClientDatabase(db: DatabaseSync, manifest: Manifest): void {
  const existing = tableNames(db);
  if (existing.length === 0) {
    transaction(db, () => {
      db.exec(CLIENT_SCHEMA);
      db.prepare(
        `INSERT INTO deployment
          (id, run_id, chain_id, vault, schema_version, user, provider_a, provider_b)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        manifest.runId,
        manifest.chainId,
        manifest.vault,
        SCHEMA_VERSION,
        manifest.user,
        manifest.providerA,
        manifest.providerB
      );
    });
    return;
  }
  requireTables(db, CLIENT_TABLES, "client.sqlite");
  verifyDeployment(db, manifest, null);
}

function initProviderDatabase(db: DatabaseSync, manifest: Manifest, key: ProviderKey): void {
  const existing = tableNames(db);
  const provider = providerAddress(manifest, key);
  if (existing.length === 0) {
    transaction(db, () => {
      db.exec(PROVIDER_SCHEMA);
      db.prepare(
        `INSERT INTO deployment
          (id, run_id, chain_id, vault, schema_version, user, provider, provider_a, provider_b)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        manifest.runId,
        manifest.chainId,
        manifest.vault,
        SCHEMA_VERSION,
        manifest.user,
        provider,
        manifest.providerA,
        manifest.providerB
      );
      installRequestSchema(db);
    });
    return;
  }
  requireTables(db, PROVIDER_TABLES, `${key}.sqlite`);
  verifyDeployment(db, manifest, key);
  verifyProviderStorageRevision(db, `${key}.sqlite`);
}

export class ActorStore {
  readonly manifest: Manifest;
  readonly epoch: UInt;
  private readonly clientDb: DatabaseSync;
  private readonly providerDbs: Record<ProviderKey, DatabaseSync>;
  private closed = false;

  constructor(manifest: Manifest, epoch: UInt, dataDir: string) {
    this.manifest = manifest;
    this.epoch = epoch;
    mkdirSync(dataDir, { recursive: true });

    let clientDb: DatabaseSync | undefined;
    let dbA: DatabaseSync | undefined;
    let dbB: DatabaseSync | undefined;
    try {
      clientDb = openDatabase(join(dataDir, "client.sqlite"));
      dbA = openDatabase(join(dataDir, "A.sqlite"));
      dbB = openDatabase(join(dataDir, "B.sqlite"));
      initClientDatabase(clientDb, manifest);
      initProviderDatabase(dbA, manifest, "A");
      initProviderDatabase(dbB, manifest, "B");
    } catch (error) {
      for (const db of [clientDb, dbA, dbB]) {
        if (db !== undefined) {
          try {
            db.close();
          } catch {
            // Best-effort cleanup after a failed open.
          }
        }
      }
      throw error;
    }
    this.clientDb = clientDb;
    this.providerDbs = { A: dbA, B: dbB };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const errors: unknown[] = [];
    for (const db of [this.clientDb, this.providerDbs.A, this.providerDbs.B]) {
      try {
        db.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors[0];
  }

  private assertOpen(): void {
    if (this.closed) throw new ActorError("CLOSED", "actors instance is closed");
  }

  private providerDb(key: ProviderKey): DatabaseSync {
    this.assertOpen();
    return this.providerDbs[key];
  }

  getSigningState(key: ProviderKey): SigningStateRow | undefined {
    this.assertOpen();
    return this.clientDb
      .prepare("SELECT * FROM signing_state WHERE user = ? AND epoch = ? AND provider = ?")
      .get(this.manifest.user, this.epoch, providerAddress(this.manifest, key)) as unknown as
      | SigningStateRow
      | undefined;
  }

  saveSigningState(key: ProviderKey, row: SigningStateRow): void {
    this.assertOpen();
    this.clientDb
      .prepare(
        `INSERT INTO signing_state
          (user, epoch, provider, last_nonce, cumulative_amount, pending_id, pending_ticket_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user, epoch, provider) DO UPDATE SET
           last_nonce = excluded.last_nonce,
           cumulative_amount = excluded.cumulative_amount,
           pending_id = excluded.pending_id,
           pending_ticket_json = excluded.pending_ticket_json`
      )
      .run(
        row.user,
        row.epoch,
        row.provider,
        row.last_nonce,
        row.cumulative_amount,
        row.pending_id,
        row.pending_ticket_json
      );
  }

  getUsage(key: ProviderKey, requestId: string): UsageRow | undefined {
    return this.providerDb(key)
      .prepare("SELECT * FROM usage_log WHERE request_id = ?")
      .get(requestId) as unknown as UsageRow | undefined;
  }

  findUsages(requestId: string): Array<{ key: ProviderKey; row: UsageRow }> {
    this.assertOpen();
    const found: Array<{ key: ProviderKey; row: UsageRow }> = [];
    for (const key of PROVIDER_KEYS) {
      const row = this.getUsage(key, requestId);
      if (row !== undefined) found.push({ key, row });
    }
    return found;
  }

  findDecisions(requestId: string): Array<{ key: ProviderKey; row: RequestDecisionRow }> {
    this.assertOpen();
    const found: Array<{ key: ProviderKey; row: RequestDecisionRow }> = [];
    for (const key of PROVIDER_KEYS) {
      const row = this.providerDb(key)
        .prepare("SELECT * FROM request_decision WHERE request_id = ?")
        .get(requestId) as unknown as RequestDecisionRow | undefined;
      if (row !== undefined) found.push({ key, row });
    }
    return found;
  }

  listUsage(key: ProviderKey, user: string, epoch: UInt): UsageRow[] {
    return this.providerDb(key)
      .prepare(
        `SELECT * FROM usage_log
         WHERE user = ? AND epoch = ? AND provider = ?
         ORDER BY rowid ASC`
      )
      .all(user, epoch, providerAddress(this.manifest, key)) as unknown as UsageRow[];
  }

  pendingReservation(key: ProviderKey): string | undefined {
    const row = this.providerDb(key).prepare(
      `SELECT request_id FROM request_decision
       WHERE user = ? AND epoch = ? AND provider = ? AND outcome IN ('RESERVING', 'RESERVED')
       LIMIT 1`
    ).get(this.manifest.user, this.epoch, providerAddress(this.manifest, key));
    return row?.request_id as string | undefined;
  }

  hasUnsentRefusal(key: ProviderKey): boolean {
    // VERIFYING / REFUSING is also used while the signer is still working.
    // Only a known refusal (including legacy DECLINE rows) stops the other provider.
    return this.providerDb(key).prepare(
      `SELECT 1 FROM usage_log WHERE user = ? AND epoch = ? AND provider = ?
       AND ((stage = 'REFUSING' AND state = 'UNSIGNED')
         OR (stage = 'DELIVERED' AND mode = 'DECLINE')) LIMIT 1`
    ).get(this.manifest.user, this.epoch, providerAddress(this.manifest, key)) !== undefined;
  }

  markReserved(key: ProviderKey, requestId: string): void {
    const result = this.providerDb(key)
      .prepare("UPDATE request_decision SET outcome = 'RESERVED' WHERE request_id = ? AND outcome = 'RESERVING'")
      .run(requestId);
    if (result.changes !== 1) throw new ActorError("INTEGRITY", "reservation parameters are missing");
  }

  clearProvisional(key: ProviderKey, requestId: string): void {
    const removed = this.providerDb(key)
      .prepare("DELETE FROM request_decision WHERE request_id = ? AND outcome IN ('RESERVING', 'RESERVED', 'LEGACY_OVER_LIMIT')")
      .run(requestId);
    if (removed.changes !== 1) {
      throw new ActorError("INTEGRITY", "reservation parameters are missing");
    }
  }

  insertUsage(key: ProviderKey, row: NewUsageRow): void {
    const db = this.providerDb(key);
    transaction(db, () => {
      this.clearProvisional(key, row.request_id);
      db.prepare(
        `INSERT INTO usage_log
          (request_id, user, epoch, provider, limit_amount, units, unit_price, fee,
           result_json, state, stage, mode, error_code, notice_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        row.request_id,
        row.user,
        row.epoch,
        row.provider,
        row.limit_amount,
        row.units,
        row.unit_price,
        row.fee,
        row.result_json,
        row.state,
        row.stage,
        row.mode,
        row.error_code ?? null,
        row.notice_reason ?? null
      );
    });
  }

  setUsageStage(
    key: ProviderKey,
    requestId: string,
    state: UsageState,
    stage: UsageStage,
    errorCode: string | null = null,
    noticeReason: NoticeReason | null = null
  ): void {
    const result = this.providerDb(key)
      .prepare(
        `UPDATE usage_log
         SET state = ?, stage = ?, error_code = ?, notice_reason = ?
         WHERE request_id = ?`
      )
      .run(state, stage, errorCode, noticeReason, requestId);
    if (Number(result.changes) !== 1) {
      throw new ActorError("INTEGRITY", `usage row ${requestId} was not updated`);
    }
  }

  getTicketSlot(key: ProviderKey): TicketSlotRow | undefined {
    return this.providerDb(key)
      .prepare("SELECT * FROM ticket_slot WHERE user = ? AND epoch = ? AND provider = ?")
      .get(this.manifest.user, this.epoch, providerAddress(this.manifest, key)) as unknown as
      | TicketSlotRow
      | undefined;
  }

  savePendingTicket(
    key: ProviderKey,
    requestId: string,
    ticketJson: string,
    digest: string
  ): void {
    const db = this.providerDb(key);
    transaction(db, () => {
      const usage = this.getUsage(key, requestId);
      if (usage === undefined || usage.user !== this.manifest.user || usage.epoch !== this.epoch) {
        throw new ActorError("INTEGRITY", "cannot store a pending ticket without its usage row");
      }
      if (!["DELIVERED", "REFUSING", "UNSIGNED"].includes(usage.stage)) {
        throw new ActorError("INTEGRITY", `usage ${requestId} is not in a signable stage`);
      }
      db.prepare(
        `INSERT INTO ticket_slot (user, epoch, provider)
         VALUES (?, ?, ?)
         ON CONFLICT(user, epoch, provider) DO NOTHING`
      ).run(this.manifest.user, this.epoch, usage.provider);
      const slot = this.getTicketSlot(key);
      if (slot === undefined) throw new ActorError("INTEGRITY", "ticket_slot row is missing");
      if (slot.pending_id !== null) {
        throw new ActorError("INTEGRITY", "ticket_slot already has a pending ticket");
      }
      db.prepare(
        `UPDATE ticket_slot
         SET pending_id = ?, pending_ticket_json = ?, pending_digest = ?
         WHERE user = ? AND epoch = ? AND provider = ?`
      ).run(requestId, ticketJson, digest, this.manifest.user, this.epoch, usage.provider);
      db.prepare(
        `UPDATE usage_log
         SET state = 'VERIFYING', stage = 'TICKETED', error_code = NULL, notice_reason = NULL
         WHERE request_id = ?`
      ).run(requestId);
    });
  }

  acceptPendingTicket(key: ProviderKey, requestId: string, digest: string, ticketJson: string): void {
    const db = this.providerDb(key);
    transaction(db, () => {
      const usage = this.getUsage(key, requestId);
      if (usage === undefined) {
        throw new ActorError("INTEGRITY", "cannot accept a ticket without its usage row");
      }
      const slot = this.getTicketSlot(key);
      if (slot === undefined) throw new ActorError("INTEGRITY", "ticket_slot row is missing");

      if (
        usage.state === "ACCEPTED" &&
        usage.stage === "ACCEPTED" &&
        slot.accepted_id === requestId &&
        slot.accepted_digest === digest &&
        slot.accepted_ticket_json === ticketJson
      ) {
        return;
      }
      if (usage.stage !== "TICKETED") {
        throw new ActorError("INTEGRITY", `usage ${requestId} is not waiting for confirmation`);
      }
      // Compare the exact body verified before the network call as well as the
      // id and digest. A mismatch must leave both the old ticket and usage intact.
      const replaced = db.prepare(
        `UPDATE ticket_slot
         SET accepted_id = pending_id,
             accepted_ticket_json = pending_ticket_json,
             accepted_digest = pending_digest,
             pending_id = NULL,
             pending_ticket_json = NULL,
             pending_digest = NULL
         WHERE user = ? AND epoch = ? AND provider = ?
           AND pending_id = ? AND pending_digest = ? AND pending_ticket_json = ?`
      ).run(
        this.manifest.user,
        this.epoch,
        usage.provider,
        requestId,
        digest,
        ticketJson
      );
      if (replaced.changes !== 1) {
        throw new ActorError("INTEGRITY", "confirmed ticket does not match the stored pending ticket");
      }
      db.prepare(
        `UPDATE usage_log
         SET state = 'ACCEPTED', stage = 'ACCEPTED', error_code = NULL, notice_reason = NULL
         WHERE request_id = ?`
      ).run(requestId);
    });
  }

  recordRequest(key: ProviderKey, row: RequestParams, decision: RequestDecision): void {
    const db = this.providerDb(key);
    transaction(db, () => {
      db.prepare(
        `INSERT INTO request_decision
          (request_id, user, epoch, provider, limit_amount, units, unit_price, fee, outcome, created_at, mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        row.request_id,
        row.user,
        row.epoch,
        row.provider,
        row.limit_amount,
        row.units,
        row.unit_price,
        row.fee,
        decision.outcome,
        unixSeconds(),
        decision.mode
      );
      if (decision.outcome === "OVER_LIMIT") this.logOverLimit(key, row);
    });
  }

  logOverLimit(key: ProviderKey, row: RequestParams): void {
    this.recordAnomaly(key, row.request_id, "OVER_LIMIT", {
      limit: row.limit_amount, units: row.units, unitPrice: row.unit_price, fee: row.fee
    });
  }

  recordAnomaly(
    key: ProviderKey,
    requestId: string | null,
    code: string,
    detail: unknown
  ): void {
    this.providerDb(key)
      .prepare(
        `INSERT INTO anomaly_log (request_id, provider, code, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        requestId,
        providerAddress(this.manifest, key),
        code,
        JSON.stringify(detail ?? null),
        unixSeconds()
      );
  }
}
