import { DatabaseSync } from "node:sqlite";
import { isAddress } from "ethers";
import { GatewayError } from "../protocol/http.ts";
import { uint } from "../protocol/typed.ts";
import type { Address, Manifest, UInt } from "../protocol/v1.ts";

export const SCHEMA_VERSION = 1;
export const DEFAULT_BUSY_TIMEOUT_MS = 2000;
export const MAX_BUSY_TIMEOUT_MS = 10000;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

const LEDGER_TABLES = [
  "deployment",
  "account_snapshot",
  "account_control",
  "provider_ledger",
  "reservation",
  "rejected_request",
] as const;

type LedgerTableName = (typeof LEDGER_TABLES)[number];

const REQUIRED_TABLE_COLUMNS: Record<LedgerTableName, readonly string[]> = {
  deployment: ["id", "run_id", "chain_id", "vault", "schema_version", "provider_a", "provider_b"],
  account_snapshot: [
    "user",
    "block_number",
    "epoch",
    "session",
    "phase",
    "deadline",
    "balance",
    "settled_a",
    "settled_b",
  ],
  account_control: ["user", "epoch", "closing", "pause_reason"],
  provider_ledger: ["user", "epoch", "provider", "last_nonce", "registered_total", "last_digest"],
  reservation: [
    "request_id",
    "user",
    "epoch",
    "provider",
    "limit_amount",
    "status",
    "fee",
    "nonce",
    "cumulative_amount",
    "digest",
    "reason",
  ],
  rejected_request: ["request_id", "user", "epoch", "provider", "limit_amount", "code"],
};

const REQUIRED_INDEXES = [
  "idx_reservation_inflight",
  "idx_reservation_confirmed_nonce",
] as const;

export type NormalizedManifest = Manifest;

export type OpenLedgerOptions = {
  busyTimeoutMs?: number;
};

type DeploymentRow = {
  run_id: string;
  chain_id: string;
  vault: string;
  schema_version: number;
  provider_a: string;
  provider_b: string;
};

type SqliteErrorLike = {
  code?: unknown;
  errcode?: unknown;
  errstr?: unknown;
  message?: unknown;
};

export class DeploymentMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeploymentMismatchError";
  }
}

export function validateId(value: unknown, field = "requestId"): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw new GatewayError("INVALID", `invalid ${field}`);
  }
  return value;
}

export function normalizeAddress(
  value: unknown,
  options?: { allowZero?: boolean; field?: string },
): Address {
  const field = options?.field ?? "address";
  if (typeof value !== "string" || !ADDRESS_PATTERN.test(value) || !isAddress(value)) {
    throw new GatewayError("INVALID", `invalid ${field}`);
  }
  const lower = value.toLowerCase();
  if (!options?.allowZero && lower === ZERO_ADDRESS) {
    throw new GatewayError("INVALID", `${field} must be non-zero`);
  }
  return lower;
}

export function validateUInt(
  value: unknown,
  options?: { positive?: boolean; field?: string },
): { text: UInt; value: bigint } {
  const field = options?.field ?? "uint";
  if (typeof value !== "string") {
    throw new GatewayError("INVALID", `invalid ${field}`);
  }
  let parsed: bigint;
  try {
    parsed = uint(value);
  } catch {
    throw new GatewayError("INVALID", `invalid ${field}`);
  }
  if (options?.positive && parsed <= 0n) {
    throw new GatewayError("INVALID", `${field} must be positive`);
  }
  return { text: value, value: parsed };
}

export function normalizeManifest(manifest: Manifest): NormalizedManifest {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new DeploymentMismatchError("manifest must be an object");
  }
  try {
    const runId = validateId(manifest.runId, "runId");
    const chainId = validateUInt(manifest.chainId, { positive: true, field: "chainId" }).text;
    const startBlock = validateUInt(manifest.startBlock, { field: "startBlock" }).text;
    const token = normalizeAddress(manifest.token, { field: "token" });
    const vault = normalizeAddress(manifest.vault, { field: "vault" });
    const user = normalizeAddress(manifest.user, { field: "user" });
    const session = normalizeAddress(manifest.session, { field: "session" });
    const providerA = normalizeAddress(manifest.providerA, { field: "providerA" });
    const providerB = normalizeAddress(manifest.providerB, { field: "providerB" });
    if (providerA === providerB) {
      throw new DeploymentMismatchError("providerA and providerB must be distinct");
    }
    return {
      runId,
      chainId,
      token,
      vault,
      startBlock,
      user,
      session,
      providerA,
      providerB,
    };
  } catch (error) {
    if (error instanceof DeploymentMismatchError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : "invalid manifest";
    throw new DeploymentMismatchError(`invalid manifest: ${detail}`);
  }
}

function resolveBusyTimeout(busyTimeoutMs?: number): number {
  const value = busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 0 || value > MAX_BUSY_TIMEOUT_MS) {
    throw new RangeError(`busyTimeoutMs must be an integer between 0 and ${MAX_BUSY_TIMEOUT_MS}`);
  }
  return value;
}

export function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error as SqliteErrorLike;
  if (typeof err.errcode === "number") {
    const primary = err.errcode & 0xff;
    if (primary === 5 || primary === 6) {
      return true;
    }
  }
  const text = `${typeof err.errstr === "string" ? err.errstr : ""} ${typeof err.message === "string" ? err.message : ""}`;
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(text);
}

export function readQuery<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (isSqliteBusyError(error)) {
      throw new GatewayError("RETRY", "database is busy");
    }
    throw error;
  }
}

export function writeTransaction<T>(db: DatabaseSync, fn: () => T): T {
  let started = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    started = true;
    const result = fn();
    db.exec("COMMIT");
    started = false;
    return result;
  } catch (error) {
    if (started && db.isTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors if SQLite already terminated the transaction.
      }
    }
    if (isSqliteBusyError(error)) {
      throw new GatewayError("RETRY", "database is busy");
    }
    throw error;
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS deployment (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  run_id TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  vault TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  provider_a TEXT NOT NULL,
  provider_b TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS account_snapshot (
  user TEXT PRIMARY KEY,
  block_number TEXT NOT NULL,
  epoch TEXT NOT NULL,
  session TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('EMPTY', 'ACTIVE', 'FROZEN', 'CLOSED')),
  deadline TEXT NOT NULL,
  balance TEXT NOT NULL,
  settled_a TEXT NOT NULL,
  settled_b TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS account_control (
  user TEXT NOT NULL,
  epoch TEXT NOT NULL,
  closing INTEGER NOT NULL DEFAULT 0 CHECK (closing IN (0, 1)),
  pause_reason TEXT,
  PRIMARY KEY (user, epoch)
);

CREATE TABLE IF NOT EXISTS provider_ledger (
  user TEXT NOT NULL,
  epoch TEXT NOT NULL,
  provider TEXT NOT NULL,
  last_nonce TEXT NOT NULL,
  registered_total TEXT NOT NULL,
  last_digest TEXT,
  PRIMARY KEY (user, epoch, provider)
);

CREATE TABLE IF NOT EXISTS reservation (
  request_id TEXT PRIMARY KEY,
  user TEXT NOT NULL,
  epoch TEXT NOT NULL,
  provider TEXT NOT NULL,
  limit_amount TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RESERVED', 'AWAITING_SIGNATURE', 'CONFIRMED', 'EXPIRED')),
  fee TEXT,
  nonce TEXT,
  cumulative_amount TEXT,
  digest TEXT,
  signature_hash TEXT,
  reason TEXT,
  CHECK (
    status <> 'CONFIRMED'
    OR (
      fee IS NOT NULL AND nonce IS NOT NULL AND cumulative_amount IS NOT NULL
      AND digest IS NOT NULL AND signature_hash IS NOT NULL
    )
  ),
  FOREIGN KEY (user, epoch, provider) REFERENCES provider_ledger (user, epoch, provider)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_reservation_inflight
  ON reservation (user, epoch, provider)
  WHERE status IN ('RESERVED', 'AWAITING_SIGNATURE');

CREATE UNIQUE INDEX IF NOT EXISTS idx_reservation_confirmed_nonce
  ON reservation (user, epoch, provider, nonce)
  WHERE status = 'CONFIRMED';

CREATE INDEX IF NOT EXISTS idx_reservation_user_epoch_status
  ON reservation (user, epoch, status);

CREATE TABLE IF NOT EXISTS rejected_request (
  request_id TEXT PRIMARY KEY,
  user TEXT NOT NULL,
  epoch TEXT NOT NULL,
  provider TEXT NOT NULL,
  limit_amount TEXT NOT NULL,
  code TEXT NOT NULL CHECK (code IN ('NO_BUDGET', 'BUSY', 'NOT_OPEN'))
);
`;

function existingLedgerTables(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  const found = new Set<string>();
  for (const row of rows) {
    if ((LEDGER_TABLES as readonly string[]).includes(row.name)) {
      found.add(row.name);
    }
  }
  return found;
}

function existingLedgerIndexes(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
    .all() as Array<{ name: string }>;
  const found = new Set<string>();
  for (const row of rows) {
    found.add(row.name);
  }
  return found;
}

function verifyExistingSchemaAndDeployment(
  db: DatabaseSync,
  tables: Set<string>,
  manifest: NormalizedManifest,
): void {
  const missingTables = LEDGER_TABLES.filter((name) => !tables.has(name));
  if (missingTables.length > 0) {
    throw new DeploymentMismatchError(
      `incomplete ledger schema: missing required table(s): ${missingTables.join(", ")}`,
    );
  }

  for (const table of LEDGER_TABLES) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    const present = new Set(columns.map((c) => c.name));
    const missingCols = REQUIRED_TABLE_COLUMNS[table].filter((col) => !present.has(col));
    if (missingCols.length > 0) {
      throw new DeploymentMismatchError(
        `corrupt ledger schema: table ${table} missing column(s): ${missingCols.join(", ")}`,
      );
    }
  }

  const indexes = existingLedgerIndexes(db);
  const missingIndexes = REQUIRED_INDEXES.filter((idx) => !indexes.has(idx));
  if (missingIndexes.length > 0) {
    throw new DeploymentMismatchError(
      `incomplete ledger schema: missing required index(es): ${missingIndexes.join(", ")}`,
    );
  }

  const rows = readDeploymentRows(db);
  if (rows.length === 0) {
    throw new DeploymentMismatchError(
      "incomplete ledger schema: deployment table has no identity row",
    );
  }
  if (rows.length > 1) {
    throw new DeploymentMismatchError(
      "corrupt ledger schema: deployment table must contain exactly one row",
    );
  }
  assertDeploymentMatches(rows[0]!, manifest);
}

function assertDeploymentMatches(row: DeploymentRow, manifest: NormalizedManifest): void {
  if (row.schema_version !== SCHEMA_VERSION) {
    throw new DeploymentMismatchError(
      `schema_version mismatch: expected ${SCHEMA_VERSION}, found ${String(row.schema_version)}`,
    );
  }
  if (row.run_id !== manifest.runId) {
    throw new DeploymentMismatchError(
      `run_id mismatch: expected ${manifest.runId}, found ${row.run_id}`,
    );
  }
  if (row.chain_id !== manifest.chainId) {
    throw new DeploymentMismatchError(
      `chain_id mismatch: expected ${manifest.chainId}, found ${row.chain_id}`,
    );
  }
  if (row.vault.toLowerCase() !== manifest.vault) {
    throw new DeploymentMismatchError(
      `vault mismatch: expected ${manifest.vault}, found ${row.vault}`,
    );
  }
  if (row.provider_a.toLowerCase() !== manifest.providerA || row.provider_b.toLowerCase() !== manifest.providerB) {
    throw new DeploymentMismatchError("provider deployment order mismatch");
  }
}

function readDeploymentRows(db: DatabaseSync): DeploymentRow[] {
  const columns = db
    .prepare("PRAGMA table_info(deployment)")
    .all() as Array<{ name: string }>;
  const colNames = new Set(columns.map((c) => c.name));
  const required = ["run_id", "chain_id", "vault", "schema_version", "provider_a", "provider_b"];
  for (const col of required) {
    if (!colNames.has(col)) {
      throw new DeploymentMismatchError(`deployment table missing column ${col}`);
    }
  }
  return db
    .prepare("SELECT run_id, chain_id, vault, schema_version, provider_a, provider_b FROM deployment")
    .all() as DeploymentRow[];
}

function ensureWalIfFileBacked(db: DatabaseSync): void {
  const filePath = db.location();
  if (!filePath) {
    return;
  }
  const modeRow = db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
  if (modeRow?.journal_mode?.toLowerCase() !== "wal") {
    db.exec("PRAGMA journal_mode = WAL");
  }
}

// Batch 1 databases could not confirm tickets yet. Upgrade in place, but refuse
// to invent a signature hash if a damaged database already contains CONFIRMED rows.
function ensureSignatureHashColumn(db: DatabaseSync): void {
  const hasColumn = () =>
    db
      .prepare("SELECT 1 FROM pragma_table_info('reservation') WHERE name = 'signature_hash'")
      .get();
  if (readQuery(hasColumn)) {
    return;
  }
  writeTransaction(db, () => {
    if (hasColumn()) {
      return;
    }
    if (db.prepare("SELECT 1 FROM reservation WHERE status = 'CONFIRMED' LIMIT 1").get()) {
      throw new DeploymentMismatchError(
        "corrupt ledger schema: confirmed reservations missing signature_hash column",
      );
    }
    db.exec("ALTER TABLE reservation ADD COLUMN signature_hash TEXT");
  });
}

function configurePragmas(db: DatabaseSync, options?: OpenLedgerOptions): void {
  db.exec("PRAGMA foreign_keys = ON");
  if (options?.busyTimeoutMs !== undefined) {
    const ms = resolveBusyTimeout(options.busyTimeoutMs);
    db.exec(`PRAGMA busy_timeout = ${ms}`);
  } else {
    const current = db.prepare("PRAGMA busy_timeout").get() as { timeout?: number } | undefined;
    if (!current || typeof current.timeout !== "number" || current.timeout === 0) {
      db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
    }
  }
}

export function initLedgerDatabase(
  db: DatabaseSync,
  manifest: Manifest,
  options?: OpenLedgerOptions,
): NormalizedManifest {
  const normalized = normalizeManifest(manifest);
  configurePragmas(db, options);

  // Check existing schema and deployment read-only first so a damaged or mismatched DB is never modified.
  const tables = readQuery(() => existingLedgerTables(db));
  if (tables.size > 0) {
    readQuery(() => verifyExistingSchemaAndDeployment(db, tables, normalized));
    ensureSignatureHashColumn(db);
    return normalized;
  }

  readQuery(() => ensureWalIfFileBacked(db));

  writeTransaction(db, () => {
    const currentTables = existingLedgerTables(db);
    if (currentTables.size > 0) {
      verifyExistingSchemaAndDeployment(db, currentTables, normalized);
      return;
    }
    db.exec(SCHEMA_SQL);
    db.prepare(
      `INSERT INTO deployment (id, run_id, chain_id, vault, schema_version, provider_a, provider_b)
       VALUES (1, ?, ?, ?, ?, ?, ?)`,
    ).run(
      normalized.runId,
      normalized.chainId,
      normalized.vault,
      SCHEMA_VERSION,
      normalized.providerA,
      normalized.providerB,
    );
  });

  return normalized;
}

export function openLedgerDatabase(
  location: string,
  manifest: Manifest,
  options?: OpenLedgerOptions,
): DatabaseSync {
  const busyTimeoutMs = resolveBusyTimeout(options?.busyTimeoutMs);
  const normalized = normalizeManifest(manifest);
  const db = new DatabaseSync(location, {
    timeout: busyTimeoutMs,
    enableForeignKeyConstraints: true,
  });
  try {
    initLedgerDatabase(db, normalized, { busyTimeoutMs });
    return db;
  } catch (error) {
    closeLedgerDatabase(db);
    throw error;
  }
}

export function closeLedgerDatabase(db: DatabaseSync): void {
  if (db.isOpen) {
    db.close();
  }
}
