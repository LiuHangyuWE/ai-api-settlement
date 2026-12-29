import type { DatabaseSync } from "node:sqlite";
import { GatewayError } from "../protocol/http.ts";
import type { Code } from "../protocol/http.ts";
import { uint } from "../protocol/typed.ts";
import type {
  Account,
  Address,
  Confirmation,
  Gateway,
  Manifest,
  Preparation,
  Receipt,
  Refusal,
  Reservation,
  Snapshot,
  SnapshotReader,
  UInt,
} from "../protocol/v1.ts";
import { applySnapshot, computeAccountView, readStoredSnapshot, validateSnapshot } from "./account.ts";
import type { AccountView } from "./account.ts";
import {
  initLedgerDatabase,
  normalizeAddress,
  readQuery,
  validateId,
  validateUInt,
  writeTransaction,
} from "./db.ts";
import type { NormalizedManifest } from "./db.ts";
import {
  checkConfirmedReplay,
  parseConfirmationData,
  parseRefusalReason,
  readReservation,
  recoverVoucherSigner,
  registerConfirmedTicket,
  requireReservation,
  rowToReceipt,
} from "./tickets.ts";

export type GatewayDeps = {
  manifest: Manifest;
  db: DatabaseSync;
  readSnapshot: SnapshotReader;
  busyTimeoutMs?: number;
};

type NormalizedReservation = {
  requestId: string;
  user: Address;
  epoch: UInt;
  provider: Address;
  limit: UInt;
  limitBigInt: bigint;
};

type RejectedRow = {
  request_id: string;
  user: Address;
  epoch: UInt;
  provider: Address;
  limit_amount: UInt;
  code: "NO_BUDGET" | "BUSY" | "NOT_OPEN";
};

type ReserveOutcome =
  | { kind: "receipt"; receipt: Receipt }
  | { kind: "error"; code: Code; detail: string };

function normalizeReservationInput(
  input: unknown,
  manifest: NormalizedManifest,
): NormalizedReservation {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new GatewayError("INVALID", "reservation input must be an object");
  }
  const raw = input as Record<string, unknown>;
  const requestId = validateId(raw.requestId, "requestId");
  const user = normalizeAddress(raw.user, { field: "user" });
  const epoch = validateUInt(raw.epoch, { field: "epoch" }).text;
  const provider = normalizeAddress(raw.provider, { field: "provider" });
  if (provider !== manifest.providerA && provider !== manifest.providerB) {
    throw new GatewayError("INVALID", "provider is not configured in deployment");
  }
  const limit = validateUInt(raw.limit, { positive: true, field: "limit" });
  return {
    requestId,
    user,
    epoch,
    provider,
    limit: limit.text,
    limitBigInt: limit.value,
  };
}

function findExistingOutcome(
  db: DatabaseSync,
  req: NormalizedReservation,
): ReserveOutcome | null {
  const existing = readReservation(db, req.requestId);
  if (existing) {
    if (
      existing.user === req.user &&
      existing.epoch === req.epoch &&
      existing.provider === req.provider &&
      existing.limit_amount === req.limit
    ) {
      return { kind: "receipt", receipt: rowToReceipt(existing) };
    }
    return { kind: "error", code: "CONFLICT", detail: "requestId already used with different parameters" };
  }

  const rejected = db
    .prepare(
      `SELECT request_id, user, epoch, provider, limit_amount, code
       FROM rejected_request
       WHERE request_id = ?`,
    )
    .get(req.requestId) as RejectedRow | undefined;

  if (rejected) {
    if (
      rejected.user === req.user &&
      rejected.epoch === req.epoch &&
      rejected.provider === req.provider &&
      rejected.limit_amount === req.limit
    ) {
      return { kind: "error", code: rejected.code, detail: rejected.code };
    }
    return { kind: "error", code: "CONFLICT", detail: "requestId previously rejected with different parameters" };
  }

  return null;
}

function persistRejection(
  db: DatabaseSync,
  req: NormalizedReservation,
  code: "NO_BUDGET" | "BUSY" | "NOT_OPEN",
  detail: string,
): ReserveOutcome {
  db.prepare(
    `INSERT INTO rejected_request (request_id, user, epoch, provider, limit_amount, code)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(req.requestId, req.user, req.epoch, req.provider, req.limit, code);
  return { kind: "error", code, detail };
}

async function fetchValidatedSnapshot(
  readSnapshot: SnapshotReader,
  user: Address,
  manifest: NormalizedManifest,
): Promise<Snapshot> {
  let rawSnapshot: Snapshot;
  try {
    rawSnapshot = await readSnapshot(user);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "snapshot read failed";
    throw new GatewayError("CHAIN_UNAVAILABLE", detail);
  }
  return validateSnapshot(rawSnapshot, user, manifest);
}

export function createGateway(deps: GatewayDeps): Gateway {
  const { db, readSnapshot } = deps;
  const manifest = initLedgerDatabase(db, deps.manifest, {
    busyTimeoutMs: deps.busyTimeoutMs,
  });

  function knownBlockForUser(user: Address): bigint | null {
    const row = readQuery(() => readStoredSnapshot(db, user));
    return row ? uint(row.block_number) : null;
  }

  // Verify the latest chain snapshot inside a write transaction before confirming
  // a ticket or preparing a close list. Returning GatewayError lets the caller commit
  // snapshot updates, expired reservations, and reconciliation pause reasons first.
  function verifyActiveAccountForEpoch(
    snapshot: Snapshot,
    epoch: UInt,
    knownBlockBeforeRead: bigint | null,
  ): AccountView | GatewayError {
    const applied = applySnapshot(db, manifest, snapshot, knownBlockBeforeRead);
    if (applied.status === "STALE") {
      return new GatewayError("CHAIN_UNAVAILABLE", "snapshot block is older than stored state");
    }
    const view = computeAccountView(db, manifest, snapshot.user, {
      chainVerified: true,
      persistAnomalies: true,
    });
    if (
      !view ||
      view.account.phase !== "ACTIVE" ||
      view.account.epoch !== epoch ||
      applied.status === "ANOMALY" ||
      view.detectedAnomaly !== null ||
      (view.pauseReason !== null && view.pauseReason !== "AWAITING_SIGNATURE")
    ) {
      return new GatewayError("NOT_OPEN", "account cannot register tickets or prepare close");
    }
    return view;
  }

  async function lookup(id: string): Promise<Receipt> {
    const requestId = validateId(id, "requestId");
    const outcome = readQuery<ReserveOutcome | null>(() => {
      const existing = readReservation(db, requestId);
      if (existing) {
        return { kind: "receipt", receipt: rowToReceipt(existing) };
      }

      const rejected = db
        .prepare(
          `SELECT request_id, user, epoch, provider, limit_amount, code
           FROM rejected_request
           WHERE request_id = ?`,
        )
        .get(requestId) as RejectedRow | undefined;
      if (rejected) {
        return { kind: "error", code: rejected.code, detail: rejected.code };
      }

      return null;
    });

    if (!outcome) {
      throw new GatewayError("NOT_FOUND", "reservation not found");
    }
    if (outcome.kind === "error") {
      throw new GatewayError(outcome.code, outcome.detail);
    }
    return outcome.receipt;
  }

  async function account(userInput: Address): Promise<Account> {
    const user = normalizeAddress(userInput, { field: "user" });

    const knownBlockBeforeRead = knownBlockForUser(user);
    let verifiedSnapshot: Snapshot | null = null;
    try {
      verifiedSnapshot = await fetchValidatedSnapshot(readSnapshot, user, manifest);
    } catch (error) {
      if (!(error instanceof GatewayError) || error.code !== "CHAIN_UNAVAILABLE") {
        throw error;
      }
      verifiedSnapshot = null;
    }

    if (verifiedSnapshot !== null) {
      const snapshot = verifiedSnapshot;
      return writeTransaction(db, () => {
        const applied = applySnapshot(db, manifest, snapshot, knownBlockBeforeRead);
        const chainVerified = applied.status !== "STALE";
        const view = computeAccountView(db, manifest, user, {
          chainVerified,
          persistAnomalies: chainVerified,
        });
        if (!view) {
          throw new GatewayError("CHAIN_UNAVAILABLE", "snapshot unavailable");
        }
        return view.account;
      });
    }

    const fallback = readQuery(() =>
      computeAccountView(db, manifest, user, {
        chainVerified: false,
        persistAnomalies: false,
      }),
    );
    if (!fallback) {
      throw new GatewayError("CHAIN_UNAVAILABLE", "chain unavailable and no stored snapshot");
    }
    return fallback.account;
  }

  async function reserve(input: Reservation): Promise<Receipt> {
    const req = normalizeReservationInput(input, manifest);

    // Check existing requestId before touching the chain so valid retries succeed even if offline or frozen.
    const existing = readQuery(() => findExistingOutcome(db, req));
    if (existing) {
      if (existing.kind === "error") {
        throw new GatewayError(existing.code, existing.detail);
      }
      return existing.receipt;
    }

    // Read chain snapshot outside the SQLite write transaction.
    const knownBlockBeforeRead = knownBlockForUser(req.user);
    const snapshot = await fetchValidatedSnapshot(readSnapshot, req.user, manifest);

    const outcome = writeTransaction<ReserveOutcome>(db, () => {
      // Re-check both request tables inside BEGIN IMMEDIATE in case a concurrent call wrote first.
      const concurrent = findExistingOutcome(db, req);
      if (concurrent) {
        return concurrent;
      }

      const applied = applySnapshot(db, manifest, snapshot, knownBlockBeforeRead);
      if (applied.status === "STALE") {
        return {
          kind: "error",
          code: "CHAIN_UNAVAILABLE",
          detail: "snapshot block is older than stored state",
        };
      }
      const view = computeAccountView(db, manifest, req.user, {
        chainVerified: true,
        persistAnomalies: true,
      });
      if (!view) {
        throw new GatewayError("CHAIN_UNAVAILABLE", "snapshot unavailable");
      }

      if (view.account.gate !== "OPEN" || req.epoch !== view.account.epoch) {
        return persistRejection(db, req, "NOT_OPEN", "account is not open for this epoch");
      }

      if (view.inFlightProviders.has(req.provider)) {
        return persistRejection(db, req, "BUSY", "provider already has an in-flight reservation");
      }

      if (view.availableBigInt === null || req.limitBigInt > view.availableBigInt) {
        return persistRejection(db, req, "NO_BUDGET", "insufficient available budget");
      }

      db.prepare(
        `INSERT INTO reservation (
           request_id, user, epoch, provider, limit_amount, status,
           fee, nonce, cumulative_amount, digest, signature_hash, reason
         ) VALUES (?, ?, ?, ?, ?, 'RESERVED', NULL, NULL, NULL, NULL, NULL, NULL)`,
      ).run(req.requestId, req.user, req.epoch, req.provider, req.limit);

      return {
        kind: "receipt",
        receipt: {
          requestId: req.requestId,
          status: "RESERVED",
          digest: null,
        },
      };
    });

    if (outcome.kind === "error") {
      throw new GatewayError(outcome.code, outcome.detail);
    }
    return outcome.receipt;
  }

  async function confirm(id: string, input: Confirmation): Promise<Receipt> {
    const requestId = validateId(id, "requestId");
    const data = parseConfirmationData(input, manifest);

    const initial = readQuery(() => requireReservation(db, requestId));
    const replay = checkConfirmedReplay(initial, data);
    if (replay) {
      return replay;
    }
    if (initial.status === "EXPIRED") {
      throw new GatewayError("NOT_OPEN", "reservation expired");
    }

    // Verify signature outside the write lock; compare recovered signer against the
    // session address verified inside BEGIN IMMEDIATE.
    const signer = recoverVoucherSigner(initial, data, manifest);
    const knownBlockBeforeRead = knownBlockForUser(initial.user);
    const snapshot = await fetchValidatedSnapshot(readSnapshot, initial.user, manifest);

    const result = writeTransaction<Receipt | GatewayError>(db, () => {
      const current = requireReservation(db, requestId);
      const concurrentReplay = checkConfirmedReplay(current, data);
      if (concurrentReplay) {
        return concurrentReplay;
      }
      const view = verifyActiveAccountForEpoch(snapshot, current.epoch, knownBlockBeforeRead);
      if (view instanceof GatewayError) {
        return view;
      }
      if (current.status !== "RESERVED" && current.status !== "AWAITING_SIGNATURE") {
        return new GatewayError("NOT_OPEN", "reservation expired");
      }
      if (signer !== view.account.session) {
        return new GatewayError("BAD_TICKET", "wrong session signer");
      }
      return registerConfirmedTicket(db, current, data);
    });

    if (result instanceof GatewayError) {
      throw result;
    }
    return result;
  }

  async function refuse(id: string, input: Refusal): Promise<Receipt> {
    const requestId = validateId(id, "requestId");
    const reason = parseRefusalReason(input);

    const initial = readQuery(() => requireReservation(db, requestId));
    if (initial.status === "CONFIRMED") {
      throw new GatewayError("CONFLICT", "already confirmed");
    }
    if (initial.status === "AWAITING_SIGNATURE") {
      if (initial.reason !== reason) {
        throw new GatewayError("CONFLICT", "refusal reason changed");
      }
      return rowToReceipt(initial);
    }
    if (initial.status === "EXPIRED") {
      throw new GatewayError("NOT_OPEN", "reservation expired");
    }

    const knownBlockBeforeRead = knownBlockForUser(initial.user);
    const snapshot = await fetchValidatedSnapshot(readSnapshot, initial.user, manifest);

    const result = writeTransaction<Receipt | GatewayError>(db, () => {
      const current = requireReservation(db, requestId);
      if (current.status === "CONFIRMED") {
        return new GatewayError("CONFLICT", "already confirmed");
      }
      if (current.status === "AWAITING_SIGNATURE") {
        if (current.reason !== reason) {
          return new GatewayError("CONFLICT", "refusal reason changed");
        }
        return rowToReceipt(current);
      }

      const applied = applySnapshot(db, manifest, snapshot, knownBlockBeforeRead);
      if (applied.status === "STALE") {
        return new GatewayError("CHAIN_UNAVAILABLE", "snapshot block is older than stored state");
      }
      const view = computeAccountView(db, manifest, current.user, {
        chainVerified: true,
        persistAnomalies: true,
      });
      const refreshed = requireReservation(db, requestId);
      if (
        !view ||
        view.account.phase !== "ACTIVE" ||
        view.account.epoch !== refreshed.epoch ||
        applied.status === "ANOMALY" ||
        refreshed.status !== "RESERVED"
      ) {
        return new GatewayError("NOT_OPEN", "reservation is not active for refusal");
      }

      db.prepare(
        "UPDATE reservation SET status = 'AWAITING_SIGNATURE', reason = ? WHERE request_id = ?",
      ).run(reason, requestId);
      db.prepare(
        `UPDATE account_control
         SET pause_reason = COALESCE(pause_reason, 'AWAITING_SIGNATURE')
         WHERE user = ? AND epoch = ?`,
      ).run(refreshed.user, refreshed.epoch);
      return {
        requestId,
        status: "AWAITING_SIGNATURE",
        digest: null,
      };
    });

    if (result instanceof GatewayError) {
      throw result;
    }
    return result;
  }

  async function prepareClose(userInput: Address, epochInput: UInt): Promise<Preparation> {
    const user = normalizeAddress(userInput, { field: "user" });
    const epoch = validateUInt(epochInput, { field: "epoch" }).text;
    const knownBlockBeforeRead = knownBlockForUser(user);
    const snapshot = await fetchValidatedSnapshot(readSnapshot, user, manifest);

    const result = writeTransaction<Preparation | GatewayError>(db, () => {
      const view = verifyActiveAccountForEpoch(snapshot, epoch, knownBlockBeforeRead);
      if (view instanceof GatewayError) {
        return view;
      }
      db.prepare("UPDATE account_control SET closing = 1 WHERE user = ? AND epoch = ? AND closing = 0").run(
        user,
        epoch,
      );
      const pending = db
        .prepare(
          `SELECT request_id
           FROM reservation
           WHERE user = ? AND epoch = ? AND status IN ('RESERVED', 'AWAITING_SIGNATURE')
           ORDER BY request_id`,
        )
        .all(user, epoch) as Array<{ request_id: string }>;
      if (pending.length > 0) {
        return {
          status: "WAITING",
          pendingIds: pending.map((row) => row.request_id),
        };
      }
      return {
        status: "READY",
        list: {
          user,
          epoch,
          providerA: manifest.providerA,
          totalA: view.account.registeredA,
          providerB: manifest.providerB,
          totalB: view.account.registeredB,
        },
      };
    });

    if (result instanceof GatewayError) {
      throw result;
    }
    return result;
  }

  return {
    reserve,
    confirm,
    lookup,
    refuse,
    account,
    prepareClose,
  };
}
