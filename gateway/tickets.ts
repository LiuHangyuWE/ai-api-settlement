import type { DatabaseSync } from "node:sqlite";
import { keccak256, verifyTypedData } from "ethers";
import { GatewayError } from "../protocol/http.ts";
import { domain, uint, voucherDigest, voucherTypes } from "../protocol/typed.ts";
import type { Manifest, Receipt, Refusal, Voucher } from "../protocol/v1.ts";
import { normalizeAddress, validateUInt } from "./db.ts";

export type ReservationRow = {
  request_id: string;
  user: string;
  epoch: string;
  provider: string;
  limit_amount: string;
  status: Receipt["status"];
  fee: string | null;
  nonce: string | null;
  cumulative_amount: string | null;
  digest: string | null;
  signature_hash: string | null;
  reason: Refusal["reason"] | null;
};

export function readReservation(db: DatabaseSync, id: string): ReservationRow | undefined {
  return db
    .prepare(
      `SELECT request_id, user, epoch, provider, limit_amount, status,
              fee, nonce, cumulative_amount, digest, signature_hash, reason
       FROM reservation
       WHERE request_id = ?`,
    )
    .get(id) as ReservationRow | undefined;
}

export function requireReservation(db: DatabaseSync, id: string): ReservationRow {
  const row = readReservation(db, id);
  if (!row) {
    throw new GatewayError("NOT_FOUND", "reservation not found");
  }
  return row;
}

export function rowToReceipt(row: ReservationRow): Receipt {
  if (row.status === "CONFIRMED") {
    if (typeof row.digest !== "string") {
      throw new Error(`confirmed reservation ${row.request_id} missing digest`);
    }
    return {
      requestId: row.request_id,
      status: "CONFIRMED",
      digest: row.digest,
    };
  }
  return {
    requestId: row.request_id,
    status: row.status,
    digest: null,
  };
}

function expectObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GatewayError("INVALID", `expected object in ${field}`);
  }
  return value as Record<string, unknown>;
}

export function parseRefusalReason(input: unknown): Refusal["reason"] {
  const { reason } = expectObject(input, "refusal");
  if (reason !== "DECLINED" && reason !== "TIMEOUT") {
    throw new GatewayError("INVALID", "invalid refusal reason");
  }
  return reason;
}

export function parseConfirmationData(input: unknown, manifest: Manifest) {
  const body = expectObject(input, "confirmation");
  const fee = validateUInt(body.fee, { positive: true, field: "fee" });
  const { signature, voucher } = expectObject(body.ticket, "ticket");
  const raw = expectObject(voucher, "voucher");
  const normalizedVoucher: Voucher = {
    user: normalizeAddress(raw.user, { field: "voucher.user" }),
    provider: normalizeAddress(raw.provider, { field: "voucher.provider" }),
    epoch: validateUInt(raw.epoch, { field: "voucher.epoch" }).text,
    nonce: validateUInt(raw.nonce, { field: "voucher.nonce" }).text,
    cumulativeAmount: validateUInt(raw.cumulativeAmount, {
      field: "voucher.cumulativeAmount",
    }).text,
  };
  if (typeof signature !== "string") {
    throw new GatewayError("INVALID", "missing voucher signature");
  }
  // EIP-712 digest covers only the structured voucher message, not the signature bytes.
  // Store keccak256(signature) locally so a substituted signature on replay triggers CONFLICT.
  // On-chain OpenZeppelin ECDSA.recover requires 65 bytes with v in {27 (0x1b), 28 (0x1c)}.
  const signatureHash = /^0x[0-9a-fA-F]{130}$/.test(signature) ? keccak256(signature) : null;
  const canonicalSignature = /^0x[0-9a-fA-F]{128}(1b|1c)$/i.test(signature);
  return {
    fee,
    voucher: normalizedVoucher,
    signature,
    digest: voucherDigest(manifest, normalizedVoucher),
    signatureHash,
    canonicalSignature,
  };
}

export type ConfirmationData = ReturnType<typeof parseConfirmationData>;

export function checkConfirmedReplay(
  row: ReservationRow,
  data: ConfirmationData,
): Receipt | null {
  if (row.status !== "CONFIRMED") {
    return null;
  }
  if (
    row.fee !== data.fee.text ||
    row.digest !== data.digest ||
    !data.signatureHash ||
    row.signature_hash !== data.signatureHash
  ) {
    throw new GatewayError("CONFLICT", "confirmation differs from registered ticket");
  }
  return rowToReceipt(row);
}

export function recoverVoucherSigner(
  row: ReservationRow,
  data: ConfirmationData,
  manifest: Manifest,
): string {
  if (data.fee.value > uint(row.limit_amount)) {
    throw new GatewayError("INVALID", "fee exceeds reservation limit");
  }
  const v = data.voucher;
  if (
    v.user !== row.user ||
    v.provider !== row.provider ||
    v.epoch !== row.epoch ||
    !data.signatureHash ||
    !data.canonicalSignature
  ) {
    throw new GatewayError("BAD_TICKET", "ticket does not match reservation");
  }
  try {
    return verifyTypedData(domain(manifest), voucherTypes, v, data.signature).toLowerCase();
  } catch {
    throw new GatewayError("BAD_TICKET", "invalid voucher signature");
  }
}

// Must run inside the same BEGIN IMMEDIATE transaction as final snapshot and reservation checks.
export function registerConfirmedTicket(
  db: DatabaseSync,
  row: ReservationRow,
  data: ConfirmationData,
): Receipt {
  const ledger = db
    .prepare(
      `SELECT last_nonce, registered_total
       FROM provider_ledger
       WHERE user = ? AND epoch = ? AND provider = ?`,
    )
    .get(row.user, row.epoch, row.provider) as
    | { last_nonce: string; registered_total: string }
    | undefined;
  if (!ledger) {
    throw new Error("missing provider ledger");
  }

  const { nonce, cumulativeAmount } = data.voucher;
  if (
    uint(nonce) !== uint(ledger.last_nonce) + 1n ||
    uint(cumulativeAmount) !== uint(ledger.registered_total) + data.fee.value
  ) {
    throw new GatewayError("BAD_TICKET", "invalid nonce or cumulative amount increment");
  }

  const ledgerUpdate = db
    .prepare(
      `UPDATE provider_ledger
       SET last_nonce = ?, registered_total = ?, last_digest = ?
       WHERE user = ? AND epoch = ? AND provider = ?`,
    )
    .run(nonce, cumulativeAmount, data.digest, row.user, row.epoch, row.provider);
  if (ledgerUpdate.changes !== 1) {
    throw new Error("provider ledger update failed");
  }

  const reservationUpdate = db
    .prepare(
      `UPDATE reservation
       SET status = 'CONFIRMED', fee = ?, nonce = ?, cumulative_amount = ?,
           digest = ?, signature_hash = ?, reason = NULL
       WHERE request_id = ? AND status IN ('RESERVED', 'AWAITING_SIGNATURE')`,
    )
    .run(
      data.fee.text,
      nonce,
      cumulativeAmount,
      data.digest,
      data.signatureHash,
      row.request_id,
    );
  if (reservationUpdate.changes !== 1) {
    throw new Error("reservation confirmation update failed");
  }

  // Clear AWAITING_SIGNATURE pause only when no other awaiting reservation remains
  // and no reconciliation anomaly has replaced the pause reason. Never clears closing.
  if (row.status === "AWAITING_SIGNATURE") {
    db.prepare(
      `UPDATE account_control
       SET pause_reason = NULL
       WHERE user = ? AND epoch = ? AND pause_reason = 'AWAITING_SIGNATURE'
         AND NOT EXISTS (
           SELECT 1 FROM reservation
           WHERE user = ? AND epoch = ? AND status = 'AWAITING_SIGNATURE'
         )`,
    ).run(row.user, row.epoch, row.user, row.epoch);
  }

  return {
    requestId: row.request_id,
    status: "CONFIRMED",
    digest: data.digest,
  };
}
