import type { DatabaseSync } from "node:sqlite";
import { GatewayError } from "../protocol/http.ts";
import { uint } from "../protocol/typed.ts";
import type { Account, Address, Phase, Snapshot } from "../protocol/v1.ts";
import { normalizeAddress, validateUInt } from "./db.ts";
import type { NormalizedManifest } from "./db.ts";

const VALID_PHASES: ReadonlySet<string> = new Set<Phase>(["EMPTY", "ACTIVE", "FROZEN", "CLOSED"]);

const PHASE_ORDER: Record<Phase, number> = {
  EMPTY: 0,
  ACTIVE: 1,
  FROZEN: 2,
  CLOSED: 3,
};

export type ApplySnapshotStatus = "APPLIED" | "VERIFIED" | "SUPERSEDED" | "STALE" | "ANOMALY";

export type ApplySnapshotResult = {
  row: SnapshotRow;
  status: ApplySnapshotStatus;
  reason: string | null;
};

export type SnapshotRow = {
  user: Address;
  block_number: string;
  epoch: string;
  session: Address;
  phase: Phase;
  deadline: string;
  balance: string;
  settled_a: string;
  settled_b: string;
};

type AccountControlRow = {
  closing: number;
  pause_reason: string | null;
};

type ProviderLedgerRow = {
  provider: Address;
  registered_total: string;
};

type InFlightReservationRow = {
  provider: Address;
  limit_amount: string;
  status: "RESERVED" | "AWAITING_SIGNATURE";
};

export type AccountView = {
  account: Account;
  availableBigInt: bigint | null;
  inFlightProviders: Set<Address>;
  hasAwaitingSignature: boolean;
  closing: boolean;
  pauseReason: string | null;
  detectedAnomaly: string | null;
};

export type ComputeAccountOptions = {
  chainVerified: boolean;
  persistAnomalies: boolean;
};

export function validateSnapshot(
  snapshot: unknown,
  expectedUser: Address,
  manifest: NormalizedManifest,
): Snapshot {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new GatewayError("CHAIN_UNAVAILABLE", "snapshot must be an object");
  }
  const s = snapshot as Record<string, unknown>;
  try {
    const user = normalizeAddress(s.user, { field: "snapshot.user" });
    if (user !== expectedUser) {
      throw new GatewayError("CHAIN_UNAVAILABLE", "snapshot user mismatch");
    }
    const phaseRaw = s.phase;
    if (typeof phaseRaw !== "string" || !VALID_PHASES.has(phaseRaw)) {
      throw new GatewayError("CHAIN_UNAVAILABLE", "invalid snapshot phase");
    }
    const phase = phaseRaw as Phase;

    const block = validateUInt(s.blockNumber, { field: "snapshot.blockNumber" });
    if (block.value < uint(manifest.startBlock)) {
      throw new GatewayError("CHAIN_UNAVAILABLE", "snapshot block precedes deployment startBlock");
    }
    const epoch = validateUInt(s.epoch, { field: "snapshot.epoch" });
    const deadline = validateUInt(s.deadline, { field: "snapshot.deadline" });
    const balance = validateUInt(s.balance, { field: "snapshot.balance" });
    const settledA = validateUInt(s.settledA, { field: "snapshot.settledA" });
    const settledB = validateUInt(s.settledB, { field: "snapshot.settledB" });

    let session: Address;
    if (phase === "EMPTY") {
      if (
        epoch.value !== 0n ||
        deadline.value !== 0n ||
        balance.value !== 0n ||
        settledA.value !== 0n ||
        settledB.value !== 0n
      ) {
        throw new GatewayError("CHAIN_UNAVAILABLE", "EMPTY snapshot has non-zero fields");
      }
      session = normalizeAddress(s.session, { allowZero: true, field: "snapshot.session" });
    } else {
      if (epoch.value === 0n) {
        throw new GatewayError("CHAIN_UNAVAILABLE", "non-EMPTY snapshot must have epoch >= 1");
      }
      session = normalizeAddress(s.session, {
        allowZero: phase === "CLOSED",
        field: "snapshot.session",
      });
    }

    return {
      user,
      blockNumber: block.text,
      epoch: epoch.text,
      session,
      phase,
      deadline: deadline.text,
      balance: balance.text,
      settledA: settledA.text,
      settledB: settledB.text,
    };
  } catch (error) {
    if (error instanceof GatewayError && error.code === "CHAIN_UNAVAILABLE") {
      throw error;
    }
    const detail = error instanceof Error ? error.message : "invalid snapshot";
    throw new GatewayError("CHAIN_UNAVAILABLE", detail);
  }
}

export function readStoredSnapshot(db: DatabaseSync, user: Address): SnapshotRow | undefined {
  return db
    .prepare(
      `SELECT user, block_number, epoch, session, phase, deadline, balance, settled_a, settled_b
       FROM account_snapshot
       WHERE user = ?`,
    )
    .get(user) as SnapshotRow | undefined;
}

function ensureEpochRecords(
  db: DatabaseSync,
  manifest: NormalizedManifest,
  user: Address,
  epoch: string,
): void {
  if (uint(epoch) === 0n) {
    return;
  }
  db.prepare(
    `INSERT OR IGNORE INTO account_control (user, epoch, closing, pause_reason)
     VALUES (?, ?, 0, NULL)`,
  ).run(user, epoch);

  const insertLedger = db.prepare(
    `INSERT OR IGNORE INTO provider_ledger (user, epoch, provider, last_nonce, registered_total, last_digest)
     VALUES (?, ?, ?, '0', '0', NULL)`,
  );
  insertLedger.run(user, epoch, manifest.providerA);
  insertLedger.run(user, epoch, manifest.providerB);
}

function recordPauseReason(
  db: DatabaseSync,
  manifest: NormalizedManifest,
  user: Address,
  epoch: string,
  reason: string,
): void {
  if (uint(epoch) === 0n) {
    return;
  }
  ensureEpochRecords(db, manifest, user, epoch);
  db.prepare(
    `UPDATE account_control
     SET pause_reason = COALESCE(NULLIF(pause_reason, 'AWAITING_SIGNATURE'), ?)
     WHERE user = ? AND epoch = ?`,
  ).run(reason, user, epoch);
}

function upsertSnapshotRow(db: DatabaseSync, snapshot: Snapshot): void {
  db.prepare(
    `INSERT INTO account_snapshot (
       user, block_number, epoch, session, phase, deadline, balance, settled_a, settled_b
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user) DO UPDATE SET
       block_number = excluded.block_number,
       epoch = excluded.epoch,
       session = excluded.session,
       phase = excluded.phase,
       deadline = excluded.deadline,
       balance = excluded.balance,
       settled_a = excluded.settled_a,
       settled_b = excluded.settled_b`,
  ).run(
    snapshot.user,
    snapshot.blockNumber,
    snapshot.epoch,
    snapshot.session,
    snapshot.phase,
    snapshot.deadline,
    snapshot.balance,
    snapshot.settledA,
    snapshot.settledB,
  );
}

function expireReservationsForEpoch(db: DatabaseSync, user: Address, epoch: string): void {
  db.prepare(
    `UPDATE reservation
     SET status = 'EXPIRED'
     WHERE user = ? AND epoch = ? AND status IN ('RESERVED', 'AWAITING_SIGNATURE')`,
  ).run(user, epoch);
}

function expireReservationsBeforeEpoch(db: DatabaseSync, user: Address, currentEpoch: string): void {
  db.prepare(
    `UPDATE reservation
     SET status = 'EXPIRED'
     WHERE user = ? AND epoch <> ? AND status IN ('RESERVED', 'AWAITING_SIGNATURE')`,
  ).run(user, currentEpoch);
}

function snapshotEqualsRow(snapshot: Snapshot, row: SnapshotRow): boolean {
  return (
    snapshot.user === row.user &&
    snapshot.blockNumber === row.block_number &&
    snapshot.epoch === row.epoch &&
    snapshot.session === row.session &&
    snapshot.phase === row.phase &&
    snapshot.deadline === row.deadline &&
    snapshot.balance === row.balance &&
    snapshot.settledA === row.settled_a &&
    snapshot.settledB === row.settled_b
  );
}

// Must be called inside a BEGIN IMMEDIATE write transaction.
// knownBlockBeforeRead is the stored block_number observed before starting the RPC read:
// - If nextBlock < knownBlockBeforeRead (or knownBlockBeforeRead was omitted and nextBlock < prevBlock),
//   the RPC served lagging data -> STALE.
// - If nextBlock >= knownBlockBeforeRead but nextBlock < prevBlock, a concurrent request committed
//   a newer snapshot while our RPC read was in flight -> SUPERSEDED (keep newer row, do not fail).
export function applySnapshot(
  db: DatabaseSync,
  manifest: NormalizedManifest,
  snapshot: Snapshot,
  knownBlockBeforeRead?: bigint | null,
): ApplySnapshotResult {
  const existing = readStoredSnapshot(db, snapshot.user);
  if (!existing) {
    upsertSnapshotRow(db, snapshot);
    ensureEpochRecords(db, manifest, snapshot.user, snapshot.epoch);
    if (snapshot.phase === "CLOSED") {
      expireReservationsForEpoch(db, snapshot.user, snapshot.epoch);
    }
    return {
      row: readStoredSnapshot(db, snapshot.user)!,
      status: "APPLIED",
      reason: null,
    };
  }

  const nextBlock = uint(snapshot.blockNumber);
  const prevBlock = uint(existing.block_number);

  if (nextBlock < prevBlock) {
    if (knownBlockBeforeRead !== undefined && (knownBlockBeforeRead === null || nextBlock >= knownBlockBeforeRead)) {
      return {
        row: existing,
        status: "SUPERSEDED",
        reason: null,
      };
    }
    return {
      row: existing,
      status: "STALE",
      reason: "STALE_BLOCK",
    };
  }

  // Same block: identical content re-verifies without rewriting ledger; conflict pauses account.
  if (nextBlock === prevBlock) {
    if (snapshotEqualsRow(snapshot, existing)) {
      ensureEpochRecords(db, manifest, existing.user, existing.epoch);
      return {
        row: existing,
        status: "VERIFIED",
        reason: null,
      };
    }
    recordPauseReason(db, manifest, existing.user, existing.epoch, "SNAPSHOT_CONFLICT");
    return {
      row: existing,
      status: "ANOMALY",
      reason: "SNAPSHOT_CONFLICT",
    };
  }

  // Higher block: verify epoch, phase, session, deadline, and watermark monotonicity before replacement.
  const nextEpoch = uint(snapshot.epoch);
  const prevEpoch = uint(existing.epoch);

  if (nextEpoch < prevEpoch) {
    recordPauseReason(db, manifest, existing.user, existing.epoch, "EPOCH_REGRESSION");
    return {
      row: existing,
      status: "ANOMALY",
      reason: "EPOCH_REGRESSION",
    };
  }

  if (nextEpoch === prevEpoch) {
    if (PHASE_ORDER[snapshot.phase] < PHASE_ORDER[existing.phase]) {
      recordPauseReason(db, manifest, existing.user, existing.epoch, "PHASE_REGRESSION");
      return {
        row: existing,
        status: "ANOMALY",
        reason: "PHASE_REGRESSION",
      };
    }
    // A closed vault may clear its session key; no session change is valid while active or frozen.
    const clearedOnExit = snapshot.phase === "CLOSED" && /^0x0{40}$/.test(snapshot.session);
    if (prevEpoch > 0n && snapshot.session !== existing.session && !clearedOnExit) {
      recordPauseReason(db, manifest, existing.user, existing.epoch, "SESSION_CHANGED");
      return {
        row: existing,
        status: "ANOMALY",
        reason: "SESSION_CHANGED",
      };
    }
    if (
      existing.phase === "FROZEN" &&
      snapshot.phase === "FROZEN" &&
      snapshot.deadline !== existing.deadline
    ) {
      recordPauseReason(db, manifest, existing.user, existing.epoch, "DEADLINE_CHANGED");
      return {
        row: existing,
        status: "ANOMALY",
        reason: "DEADLINE_CHANGED",
      };
    }
    if (
      uint(snapshot.settledA) < uint(existing.settled_a) ||
      uint(snapshot.settledB) < uint(existing.settled_b)
    ) {
      recordPauseReason(db, manifest, existing.user, existing.epoch, "SETTLED_REGRESSION");
      return {
        row: existing,
        status: "ANOMALY",
        reason: "SETTLED_REGRESSION",
      };
    }
    upsertSnapshotRow(db, snapshot);
    ensureEpochRecords(db, manifest, snapshot.user, snapshot.epoch);
    if (snapshot.phase === "CLOSED") {
      expireReservationsForEpoch(db, snapshot.user, snapshot.epoch);
    }
    return {
      row: readStoredSnapshot(db, snapshot.user)!,
      status: "APPLIED",
      reason: null,
    };
  }

  // Advanced to a new epoch: preserve old epoch history, expire old in-flight reservations.
  upsertSnapshotRow(db, snapshot);
  expireReservationsBeforeEpoch(db, snapshot.user, snapshot.epoch);
  ensureEpochRecords(db, manifest, snapshot.user, snapshot.epoch);
  if (snapshot.phase === "CLOSED") {
    expireReservationsForEpoch(db, snapshot.user, snapshot.epoch);
  }
  return {
    row: readStoredSnapshot(db, snapshot.user)!,
    status: "APPLIED",
    reason: null,
  };
}

// Single source of truth for registered totals, reserved amount, available budget, and gate status.
export function computeAccountView(
  db: DatabaseSync,
  manifest: NormalizedManifest,
  user: Address,
  options: ComputeAccountOptions,
): AccountView | null {
  const snapshot = readStoredSnapshot(db, user);
  if (!snapshot) {
    return null;
  }

  const ledgerRows = db
    .prepare(
      `SELECT provider, registered_total
       FROM provider_ledger
       WHERE user = ? AND epoch = ?`,
    )
    .all(user, snapshot.epoch) as ProviderLedgerRow[];

  let registeredA = 0n;
  let registeredB = 0n;
  for (const row of ledgerRows) {
    if (row.provider === manifest.providerA) {
      registeredA = uint(row.registered_total);
    } else if (row.provider === manifest.providerB) {
      registeredB = uint(row.registered_total);
    }
  }

  const inFlightRows = db
    .prepare(
      `SELECT provider, limit_amount, status
       FROM reservation
       WHERE user = ? AND epoch = ? AND status IN ('RESERVED', 'AWAITING_SIGNATURE')`,
    )
    .all(user, snapshot.epoch) as InFlightReservationRow[];

  let reserved = 0n;
  let hasAwaitingSignature = false;
  const inFlightProviders = new Set<Address>();
  for (const row of inFlightRows) {
    reserved += uint(row.limit_amount);
    inFlightProviders.add(row.provider);
    if (row.status === "AWAITING_SIGNATURE") {
      hasAwaitingSignature = true;
    }
  }

  const control = db
    .prepare(
      `SELECT closing, pause_reason
       FROM account_control
       WHERE user = ? AND epoch = ?`,
    )
    .get(user, snapshot.epoch) as AccountControlRow | undefined;

  const closing = control?.closing === 1;
  let pauseReason = control?.pause_reason ?? null;

  const balance = uint(snapshot.balance);
  const settledA = uint(snapshot.settled_a);
  const settledB = uint(snapshot.settled_b);
  const unpaidA = registeredA - settledA;
  const unpaidB = registeredB - settledB;
  const rawAvailable = balance - unpaidA - unpaidB - reserved;

  let detectedAnomaly: string | null = null;
  if (settledA > registeredA) {
    detectedAnomaly = "SETTLED_A_EXCEEDS_REGISTERED";
  } else if (settledB > registeredB) {
    detectedAnomaly = "SETTLED_B_EXCEEDS_REGISTERED";
  } else if (snapshot.phase !== "CLOSED" && snapshot.phase !== "EMPTY" && rawAvailable < 0n) {
    detectedAnomaly = "NEGATIVE_AVAILABLE";
  }

  if (detectedAnomaly !== null && options.persistAnomalies && snapshot.phase !== "EMPTY") {
    recordPauseReason(db, manifest, user, snapshot.epoch, detectedAnomaly);
    pauseReason =
      pauseReason && pauseReason !== "AWAITING_SIGNATURE" ? pauseReason : detectedAnomaly;
  }

  let gate: Account["gate"];
  if (!options.chainVerified || snapshot.phase === "EMPTY") {
    gate = "UNAVAILABLE";
  } else if (snapshot.phase === "CLOSED") {
    gate = "CLOSED";
  } else if (snapshot.phase === "FROZEN") {
    gate = "FROZEN";
  } else if (closing) {
    gate = "CLOSING";
  } else if (hasAwaitingSignature || pauseReason !== null || detectedAnomaly !== null) {
    gate = "PAUSED";
  } else {
    gate = "OPEN";
  }

  const availableBigInt = gate === "OPEN" ? rawAvailable : null;
  const account: Account = {
    user: snapshot.user,
    blockNumber: snapshot.block_number,
    epoch: snapshot.epoch,
    session: snapshot.session,
    phase: snapshot.phase,
    deadline: snapshot.deadline,
    balance: snapshot.balance,
    settledA: snapshot.settled_a,
    settledB: snapshot.settled_b,
    runId: manifest.runId,
    registeredA: registeredA.toString(),
    registeredB: registeredB.toString(),
    reserved: reserved.toString(),
    available: availableBigInt === null ? null : availableBigInt.toString(),
    gate,
  };

  return {
    account,
    availableBigInt,
    inFlightProviders,
    hasAwaitingSignature,
    closing,
    pauseReason,
    detectedAnomaly,
  };
}
