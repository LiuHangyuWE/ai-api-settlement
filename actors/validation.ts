import { getAddress } from "ethers";
import type { Close, Manifest, Reservation, SignedVoucher, UInt, Voucher } from "../protocol/v1.ts";
import { uint } from "../protocol/typed.ts";

export type ProviderKey = "A" | "B";
export const PROVIDER_KEYS: readonly ProviderKey[] = ["A", "B"];
export type CallMode = "SIGN" | "DECLINE" | "DROP_REPLY";

export type ActorErrorCode =
  | "INVALID"
  | "OVER_LIMIT"
  | "PAIR_PENDING"
  | "CONFLICT"
  | "INTEGRITY"
  | "UNVERIFIABLE"
  | "NOT_FOUND"
  | "EXPIRED"
  | "ANOMALY"
  | "CLOSED";

export class ActorError extends Error {
  readonly code: ActorErrorCode;

  constructor(code: ActorErrorCode, message: string) {
    super(message);
    this.name = "ActorError";
    this.code = code;
  }
}

function invalid(field: string, expected: string): ActorError {
  return new ActorError("INVALID", `${field} ${expected}`);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeAddress(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.startsWith("0x")) {
    throw invalid(field, "must be a 20-byte hex address");
  }
  try {
    return getAddress(value).toLowerCase();
  } catch {
    throw invalid(field, "must be a valid 20-byte hex address");
  }
}

export function requireNonZeroAddress(value: unknown, field: string): string {
  const normalized = normalizeAddress(value, field);
  if (normalized === `0x${"0".repeat(40)}`) {
    throw invalid(field, "must not be the zero address");
  }
  return normalized;
}

export function canonicalUint(
  value: unknown,
  field: string,
  options: { positive?: boolean } = {}
): UInt {
  if (typeof value !== "string") throw invalid(field, "must be a canonical uint256 string");
  let parsed: bigint;
  try {
    parsed = uint(value);
  } catch {
    throw invalid(field, "must be a canonical uint256 string");
  }
  if (options.positive && parsed <= 0n) throw invalid(field, "must be positive");
  return parsed.toString();
}

export function requireRequestId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw invalid("requestId", "must be non-empty and use only letters, digits, '_' and '-'");
  }
  return value;
}

export function validateManifest(raw: unknown): Manifest {
  if (!isRecord(raw)) throw invalid("manifest", "must be an object");
  if (typeof raw.runId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(raw.runId)) {
    throw invalid("manifest.runId", "must be 1-64 letters, digits, '_' or '-'");
  }
  const providerA = requireNonZeroAddress(raw.providerA, "manifest.providerA");
  const providerB = requireNonZeroAddress(raw.providerB, "manifest.providerB");
  if (providerA === providerB) throw invalid("manifest.providerB", "must differ from providerA");

  return {
    runId: raw.runId,
    chainId: canonicalUint(raw.chainId, "manifest.chainId", { positive: true }),
    token: normalizeAddress(raw.token, "manifest.token"),
    vault: requireNonZeroAddress(raw.vault, "manifest.vault"),
    startBlock: canonicalUint(raw.startBlock, "manifest.startBlock"),
    user: requireNonZeroAddress(raw.user, "manifest.user"),
    session: requireNonZeroAddress(raw.session, "manifest.session"),
    providerA,
    providerB
  };
}

export function validateEpoch(value: unknown): UInt {
  return canonicalUint(value, "epoch", { positive: true });
}

export function validateDataDir(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) {
    throw invalid("dataDir", "must be a non-empty directory path");
  }
  return value;
}

export function providerAddress(manifest: Manifest, key: ProviderKey): string {
  return key === "A" ? manifest.providerA : manifest.providerB;
}

export function resolveProviderKey(provider: unknown, manifest: Manifest): ProviderKey {
  const normalized = normalizeAddress(provider, "provider");
  if (normalized === manifest.providerA) return "A";
  if (normalized === manifest.providerB) return "B";
  throw new ActorError("INVALID", "provider is neither providerA nor providerB from the manifest");
}

export function validateReservation(raw: unknown, manifest: Manifest, epoch: UInt): Reservation {
  if (!isRecord(raw)) throw invalid("request", "must be an object");
  const requestId = requireRequestId(raw.requestId);
  const user = normalizeAddress(raw.user, "request.user");
  if (user !== manifest.user) throw invalid("request.user", "must equal manifest.user");
  const requestEpoch = canonicalUint(raw.epoch, "request.epoch", { positive: true });
  if (requestEpoch !== epoch) throw invalid("request.epoch", "must equal the current epoch");
  const provider = normalizeAddress(raw.provider, "request.provider");
  resolveProviderKey(provider, manifest);
  const limit = canonicalUint(raw.limit, "request.limit", { positive: true });

  return { requestId, user, epoch: requestEpoch, provider, limit };
}

export type ValidatedCall = {
  request: Reservation;
  units: UInt;
  unitPrice: UInt;
  fee: UInt;
  mode: CallMode;
};

export function validateMode(value: unknown): CallMode {
  if (value === undefined) return "SIGN";
  if (value === "SIGN" || value === "DECLINE" || value === "DROP_REPLY") return value;
  throw invalid("mode", "must be SIGN, DECLINE or DROP_REPLY");
}

export function validateCall(raw: unknown, manifest: Manifest, epoch: UInt): ValidatedCall {
  if (!isRecord(raw)) throw invalid("call", "must be an object");
  const request = validateReservation(raw.request, manifest, epoch);
  const units = canonicalUint(raw.units, "units", { positive: true });
  const unitPrice = canonicalUint(raw.unitPrice, "unitPrice", { positive: true });
  const feeValue = BigInt(units) * BigInt(unitPrice);
  if (feeValue >= 2n ** 256n) throw invalid("fee", "must fit in uint256");
  const mode = validateMode(raw.mode);
  return { request, units, unitPrice, fee: feeValue.toString(), mode };
}

export function validateClose(raw: unknown, manifest: Manifest, epoch: UInt): Close {
  if (!isRecord(raw)) throw invalid("list", "must be an object");
  const user = normalizeAddress(raw.user, "list.user");
  if (user !== manifest.user) throw invalid("list.user", "must equal manifest.user");
  const listEpoch = canonicalUint(raw.epoch, "list.epoch", { positive: true });
  if (listEpoch !== epoch) throw invalid("list.epoch", "must equal the current epoch");
  const providerA = normalizeAddress(raw.providerA, "list.providerA");
  const providerB = normalizeAddress(raw.providerB, "list.providerB");
  if (providerA !== manifest.providerA || providerB !== manifest.providerB) {
    throw invalid("list.providers", "must be providerA then providerB from the manifest");
  }
  return {
    user,
    epoch: listEpoch,
    providerA,
    providerB,
    totalA: canonicalUint(raw.totalA, "list.totalA"),
    totalB: canonicalUint(raw.totalB, "list.totalB")
  };
}

export function parseSignedVoucher(raw: unknown): SignedVoucher {
  if (!isRecord(raw) || !isRecord(raw.voucher)) throw invalid("ticket", "must be a SignedVoucher");
  const v = raw.voucher;
  if (typeof raw.signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(raw.signature)) {
    throw invalid("ticket.signature", "must be a hex string");
  }
  const voucher: Voucher = {
    user: normalizeAddress(v.user, "ticket.user"),
    provider: normalizeAddress(v.provider, "ticket.provider"),
    epoch: canonicalUint(v.epoch, "ticket.epoch"),
    nonce: canonicalUint(v.nonce, "ticket.nonce"),
    cumulativeAmount: canonicalUint(v.cumulativeAmount, "ticket.cumulativeAmount")
  };
  return { voucher, signature: raw.signature };
}

export function normalizeDigest(value: unknown, field = "digest"): string {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new ActorError("INTEGRITY", `${field} must be a 32-byte hex digest`);
  }
  return value.toLowerCase();
}
