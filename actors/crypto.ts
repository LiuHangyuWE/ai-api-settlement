import { verifyTypedData } from "ethers";
import type { Signer } from "ethers";
import type { Close, Manifest, Refusal, SignedVoucher, Voucher } from "../protocol/v1.ts";
import { closeTypes, domain, voucherDigest, voucherTypes } from "../protocol/typed.ts";
import { ActorError, normalizeDigest } from "./validation.ts";

export type SignerLike = Pick<Signer, "signTypedData">;

export type CloseSigners = {
  A: SignerLike;
  B: SignerLike;
};

function signerRefusal(error: unknown, depth = 0): Refusal | null {
  if (depth > 3 || typeof error !== "object" || error === null) return null;
  const record = error as Record<string, unknown>;
  if (record.code === "ACTION_REJECTED") {
    return record.reason === "rejected" ? { reason: "DECLINED" } : null;
  }
  if (
    record.name === "TimeoutError" ||
    record.name === "AbortError" ||
    record.code === "TIMEOUT" ||
    record.code === "ETIMEDOUT" ||
    record.code === "UND_ERR_CONNECT_TIMEOUT" ||
    record.code === "UND_ERR_HEADERS_TIMEOUT" ||
    record.code === "UND_ERR_BODY_TIMEOUT" ||
    (typeof record.message === "string" && /timed out|timeout/i.test(record.message))
  ) {
    return { reason: "TIMEOUT" };
  }
  return "cause" in record ? signerRefusal(record.cause, depth + 1) : null;
}

export function voucherRecoveredAddress(manifest: Manifest, ticket: SignedVoucher): string {
  let recovered: string;
  try {
    recovered = verifyTypedData(domain(manifest), voucherTypes, ticket.voucher, ticket.signature);
  } catch {
    throw new ActorError("INTEGRITY", "voucher signature is malformed or cannot be verified");
  }
  return recovered.toLowerCase();
}

export function assertVoucherSignature(manifest: Manifest, ticket: SignedVoucher): void {
  if (voucherRecoveredAddress(manifest, ticket) !== manifest.session) {
    throw new ActorError("INTEGRITY", "voucher was not signed by the session address");
  }
}

export function voucherDigestOf(manifest: Manifest, ticket: SignedVoucher): string {
  assertVoucherSignature(manifest, ticket);
  return normalizeDigest(voucherDigest(manifest, ticket.voucher), "local voucher digest");
}

export async function issueVoucher(
  manifest: Manifest,
  session: SignerLike,
  voucher: Voucher
): Promise<{ ticket: SignedVoucher; digest: string } | Refusal> {
  let signature: string;
  try {
    signature = await session.signTypedData(domain(manifest), voucherTypes, voucher);
  } catch (error) {
    const refusal = signerRefusal(error);
    if (refusal !== null) return refusal;
    throw new ActorError(
      "INTEGRITY",
      `session signer failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const ticket: SignedVoucher = { voucher, signature };
  const digest = voucherDigestOf(manifest, ticket);
  return { ticket, digest };
}

export function assertCloseSignature(
  manifest: Manifest,
  list: Close,
  signature: string,
  expected: "providerA" | "providerB"
): void {
  let recovered: string;
  try {
    recovered = verifyTypedData(domain(manifest), closeTypes, list, signature);
  } catch {
    throw new ActorError("INTEGRITY", `${expected} Close signature is malformed or cannot be verified`);
  }
  const wanted = expected === "providerA" ? manifest.providerA : manifest.providerB;
  if (recovered.toLowerCase() !== wanted) {
    throw new ActorError("INTEGRITY", `${expected} Close signature was produced by the wrong address`);
  }
}

export async function signClosePair(
  manifest: Manifest,
  list: Close,
  signers: CloseSigners
): Promise<{ sigA: string; sigB: string }> {
  let sigA: string;
  let sigB: string;
  try {
    sigA = await signers.A.signTypedData(domain(manifest), closeTypes, list);
    sigB = await signers.B.signTypedData(domain(manifest), closeTypes, list);
  } catch (error) {
    throw new ActorError(
      "INTEGRITY",
      `provider close signer failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  assertCloseSignature(manifest, list, sigA, "providerA");
  assertCloseSignature(manifest, list, sigB, "providerB");
  return { sigA, sigB };
}
