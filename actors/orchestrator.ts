import { GatewayError } from "../protocol/http.ts";
import type {
  Address,
  Call,
  Close,
  Gateway,
  Manifest,
  Receipt,
  Reservation,
  SignedVoucher,
  UInt,
  Usage,
  Voucher
} from "../protocol/v1.ts";
import { uint } from "../protocol/typed.ts";
import {
  issueVoucher,
  signClosePair,
  voucherDigestOf,
  type CloseSigners,
  type SignerLike
} from "./crypto.ts";
import { KeyedLock, pairLockKey, requestLockKey } from "./locks.ts";
import type {
  NoticeReason,
  NewUsageRow,
  RequestDecisionRow,
  RequestParams,
  SigningStateRow,
  UsageRow,
  UsageStage,
  UsageState
} from "./store.ts";
import { ActorStore } from "./store.ts";
import {
  ActorError,
  isRecord,
  normalizeAddress,
  normalizeDigest,
  parseSignedVoucher,
  providerAddress,
  requireRequestId,
  resolveProviderKey,
  validateCall,
  validateClose,
  type ProviderKey,
  type ValidatedCall
} from "./validation.ts";

const MAX_UINT256 = 2n ** 256n;
const NETWORK_CODES = new Set([
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_CONNECT"
]);
const TICKET_ERROR_CODES = new Set(["BAD_TICKET", "CONFLICT", "INVALID"]);
const RESERVATION_REJECTIONS = new Set(["NO_BUDGET", "NOT_OPEN", "BUSY"]);
const PENDING_TERMINAL_STAGES = new Set<UsageStage>(["TICKETED", "ANOMALY", "EXPIRED"]);

type StoredTicket = {
  id: string;
  ticket: SignedVoucher;
  ticketJson: string;
  digest: string;
};

type PendingTicket = StoredTicket & {
  fee: string;
};

type Progress = {
  lastNonce: bigint;
  cumulativeAmount: bigint;
};

export type OrchestratorOptions = {
  manifest: Manifest;
  epoch: UInt;
  gateway: Gateway;
  session: SignerLike;
  providers: CloseSigners;
  store: ActorStore;
};

function storedUint(value: unknown, field: string): bigint {
  if (typeof value !== "string") {
    throw new ActorError("INTEGRITY", `stored ${field} is not a canonical uint256 string`);
  }
  try {
    return uint(value);
  } catch {
    throw new ActorError("INTEGRITY", `stored ${field} is not a canonical uint256 string`);
  }
}

function deliveryEvidenceProblem(
  usage: UsageRow,
  manifest: Manifest,
  epoch: UInt
): string | null {
  if (
    usage.user !== manifest.user ||
    usage.epoch !== epoch ||
    (usage.provider !== manifest.providerA && usage.provider !== manifest.providerB)
  ) {
    return "usage identity does not match the current manifest and epoch";
  }
  let units: bigint;
  let unitPrice: bigint;
  let fee: bigint;
  let limit: bigint;
  try {
    units = storedUint(usage.units, "usage units");
    unitPrice = storedUint(usage.unit_price, "usage unit price");
    fee = storedUint(usage.fee, "usage fee");
    limit = storedUint(usage.limit_amount, "usage limit");
  } catch (error) {
    return error instanceof Error ? error.message : "stored usage numbers are invalid";
  }
  if (units <= 0n || unitPrice <= 0n) return "usage units and unit price must be positive";
  if (fee <= 0n || limit <= 0n) return "usage fee and reserved limit must be positive";
  const computed = units * unitPrice;
  if (computed >= MAX_UINT256) return "recomputed fee overflows uint256";
  if (computed !== fee) {
    return `stored fee ${usage.fee} does not equal units × unitPrice ${computed.toString()}`;
  }
  if (fee > limit) return "stored fee exceeds the first-delivery reserved limit";

  let recorded: unknown;
  try {
    recorded = JSON.parse(usage.result_json);
  } catch {
    return "first-delivery result_json is malformed";
  }
  if (!isRecord(recorded)) return "first-delivery result_json is not an object";
  const expected: Record<string, string> = {
    requestId: usage.request_id,
    provider: usage.provider,
    units: usage.units,
    unitPrice: usage.unit_price,
    fee: usage.fee,
    limit: usage.limit_amount
  };
  for (const [field, value] of Object.entries(expected)) {
    if (recorded[field] !== value) {
      return `first-delivery result_json.${field} does not match the usage row`;
    }
  }
  return null;
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof GatewayError) return error.code;
  if (isRecord(error) && typeof error.code === "string") return error.code;
  return undefined;
}

function isNetworkLike(error: unknown, depth = 0): boolean {
  if (depth > 2 || typeof error !== "object" || error === null) return false;
  const record = error as Record<string, unknown>;
  const code = typeof record.code === "string" ? record.code : undefined;
  if (code !== undefined && NETWORK_CODES.has(code)) return true;
  if (record.name === "AbortError" || record.name === "TimeoutError") return true;
  if (typeof record.message === "string") {
    if (
      /^Gateway HTTP \d+/.test(record.message) ||
      /fetch failed/i.test(record.message) ||
      /socket hang up/i.test(record.message) ||
      /timed out|timeout/i.test(record.message)
    ) {
      return true;
    }
  }
  if ("cause" in record) return isNetworkLike(record.cause, depth + 1);
  return false;
}

function isAmbiguousError(error: unknown): boolean {
  const code = errorCode(error);
  if (code === "RETRY" || code === "CHAIN_UNAVAILABLE") return true;
  if (code !== undefined && !NETWORK_CODES.has(code)) return false;
  return isNetworkLike(error);
}

function isTicketError(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && TICKET_ERROR_CODES.has(code);
}

function parseReceipt(raw: unknown, requestId: string): Receipt {
  if (!isRecord(raw)) throw new ActorError("INTEGRITY", "gateway returned a malformed receipt");
  if (raw.requestId !== requestId) {
    throw new ActorError("INTEGRITY", "gateway receipt is for a different requestId");
  }
  if (raw.status === "CONFIRMED") {
    return {
      requestId,
      status: "CONFIRMED",
      digest: normalizeDigest(raw.digest, "receipt digest")
    };
  }
  if (raw.status === "RESERVED" || raw.status === "AWAITING_SIGNATURE" || raw.status === "EXPIRED") {
    return { requestId, status: raw.status, digest: null };
  }
  throw new ActorError("INTEGRITY", "gateway receipt has an unknown status");
}

function sameTicket(a: SignedVoucher, b: SignedVoucher): boolean {
  return (
    a.signature === b.signature &&
    a.voucher.user === b.voucher.user &&
    a.voucher.provider === b.voucher.provider &&
    a.voucher.epoch === b.voucher.epoch &&
    a.voucher.nonce === b.voucher.nonce &&
    a.voucher.cumulativeAmount === b.voucher.cumulativeAmount
  );
}

function usageOf(row: UsageRow): Usage {
  return {
    requestId: row.request_id,
    units: row.units,
    unitPrice: row.unit_price,
    fee: row.fee,
    state: row.state
  };
}

export class Orchestrator {
  readonly manifest: Manifest;
  readonly epoch: UInt;
  private readonly gateway: Gateway;
  private readonly session: SignerLike;
  private readonly providers: CloseSigners;
  private readonly store: ActorStore;
  private readonly locks = new KeyedLock();

  constructor(options: OrchestratorOptions) {
    this.manifest = options.manifest;
    this.epoch = options.epoch;
    this.gateway = options.gateway;
    this.session = options.session;
    this.providers = options.providers;
    this.store = options.store;
  }

  /** Runs only local checks/repairs. It never touches the network. */
  initialize(): void {
    this.reconcileProvider("A");
    this.reconcileProvider("B");
  }

  async invoke(call: Call): Promise<Usage> {
    const parsed = validateCall(call, this.manifest, this.epoch);
    const key = resolveProviderKey(parsed.request.provider, this.manifest);
    const release = await this.locks.acquireMany([
      requestLockKey(parsed.request.requestId),
      pairLockKey(this.manifest.user, this.epoch, parsed.request.provider)
    ]);
    try {
      return await this.invokeLocked(key, parsed);
    } finally {
      release();
    }
  }

  async recover(requestIdValue: string): Promise<Usage> {
    const requestId = requireRequestId(requestIdValue);
    const releaseRequest = await this.locks.acquire(requestLockKey(requestId));
    try {
      const found = this.store.findUsages(requestId);
      if (found.length === 0) {
        throw new ActorError("NOT_FOUND", "no local usage exists for this requestId in the current epoch");
      }
      if (found.length > 1) {
        throw new ActorError("INTEGRITY", "requestId exists in more than one merchant database");
      }
      const key = found[0].key;
      if (found[0].row.user !== this.manifest.user || found[0].row.epoch !== this.epoch) {
        throw new ActorError("NOT_FOUND", "requestId is not part of the current user/epoch");
      }
      const releasePair = await this.locks.acquire(
        pairLockKey(this.manifest.user, this.epoch, providerAddress(this.manifest, key))
      );
      try {
        this.reconcileProvider(key);
        const current = this.store.findUsages(requestId);
        if (current.length !== 1 || current[0].key !== key) {
          throw new ActorError("INTEGRITY", "usage row changed while acquiring its pair lock");
        }
        return await this.recoverLocked(key, current[0].row);
      } finally {
        releasePair();
      }
    } finally {
      releaseRequest();
    }
  }

  async latest(provider: Address): Promise<SignedVoucher | null> {
    const key = resolveProviderKey(provider, this.manifest);
    const accepted = this.readAccepted(key);
    return accepted === null ? null : structuredClone(accepted.ticket);
  }

  async history(provider: Address): Promise<Usage[]> {
    const key = resolveProviderKey(provider, this.manifest);
    return this.store
      .listUsage(key, this.manifest.user, this.epoch)
      .map((row) => usageOf(row));
  }

  async signClose(rawList: Close): Promise<{ sigA: string; sigB: string }> {
    const list = validateClose(rawList, this.manifest, this.epoch);
    const release = await this.locks.acquireMany([
      pairLockKey(this.manifest.user, this.epoch, this.manifest.providerA),
      pairLockKey(this.manifest.user, this.epoch, this.manifest.providerB)
    ]);
    try {
      for (const key of ["A", "B"] as const) {
        const unresolved = this.reconcileProvider(key);
        const pendingId = unresolved?.request_id ?? this.store.pendingReservation(key);
        if (pendingId !== undefined) {
          throw new ActorError(
            "CONFLICT",
            `cannot sign close while ${key} has unresolved request ${pendingId}`
          );
        }
        const slot = this.store.getTicketSlot(key);
        if (slot !== undefined && (slot.pending_id !== null || slot.pending_ticket_json !== null)) {
          throw new ActorError("CONFLICT", `cannot sign close while ${key} has a pending ticket`);
        }
        const client = this.store.getSigningState(key);
        if (client === undefined || client.pending_id !== null || client.pending_ticket_json !== null) {
          throw new ActorError("CONFLICT", `cannot sign close while ${key} has a pending signing record`);
        }
      }

      const acceptedA = this.readAccepted("A");
      const acceptedB = this.readAccepted("B");
      const expectedA = acceptedA?.ticket.voucher.cumulativeAmount ?? "0";
      const expectedB = acceptedB?.ticket.voucher.cumulativeAmount ?? "0";
      if (list.totalA !== expectedA) {
        throw new ActorError("CONFLICT", "list.totalA does not match provider A's latest accepted ticket");
      }
      if (list.totalB !== expectedB) {
        throw new ActorError("CONFLICT", "list.totalB does not match provider B's latest accepted ticket");
      }

      return await signClosePair(this.manifest, list, this.providers);
    } finally {
      release();
    }
  }

  private async invokeLocked(key: ProviderKey, parsed: ValidatedCall): Promise<Usage> {
    const unresolved = this.reconcileProvider(key);
    const { request } = parsed;
    const existing = this.store.findUsages(request.requestId);
    const decisions = this.store.findDecisions(request.requestId);
    if (existing.length + decisions.length > 1) {
      throw new ActorError("INTEGRITY", "requestId has more than one local outcome record");
    }
    if (existing.length === 1) {
      const found = existing[0];
      if (found.key !== key || !this.sameCall(found.row, parsed)) {
        throw new ActorError("CONFLICT", "requestId was already used with different parameters");
      }
      if (found.row.stage === "REFUSING") {
        throw new ActorError(
          "UNVERIFIABLE",
          "refusal notice for this request is still pending; recover can retry it"
        );
      }
      if (found.row.stage === "ANOMALY") {
        throw new ActorError("ANOMALY", `request ${found.row.request_id} is waiting for manual review`);
      }
      if (found.row.stage === "EXPIRED") {
        throw new ActorError("EXPIRED", `request ${found.row.request_id} has expired`);
      }
      return usageOf(found.row);
    }
    const previous = decisions[0];
    let verified = false;
    if (previous) {
      const { row } = previous;
      if (previous.key === key && this.sameCall(row, parsed)) {
        if (row.outcome === "OVER_LIMIT" || row.outcome === "LEGACY_OVER_LIMIT") {
          throw new ActorError("OVER_LIMIT", "computed fee exceeds the reserved limit");
        }
        if (row.mode !== parsed.mode) {
          throw new ActorError("CONFLICT", "cannot change mode while a reservation is in progress");
        }
      } else if (await this.matchesPriorReservation(row, parsed)) {
        verified = true;
      } else {
        throw new ActorError("CONFLICT", "requestId was already used with different parameters");
      }
    }

    if (unresolved !== undefined) {
      throw new ActorError(
        "PAIR_PENDING",
        `provider ${key} still has unresolved request ${unresolved.request_id}`
      );
    }
    const slot = this.store.getTicketSlot(key);
    const client = this.store.getSigningState(key);
    if (
      (slot !== undefined && slot.pending_id !== null) ||
      (client !== undefined && client.pending_id !== null)
    ) {
      throw new ActorError("PAIR_PENDING", `provider ${key} has a pending ticket`);
    }

    // An acknowledged refusal is enforced by C. While the notice is pending,
    // C can still be OPEN. Only replay ids already held by C, including E's
    // direct reservations. A RESERVING intent alone does not prove delivery.
    if (!verified && previous?.row.outcome !== "RESERVED" && this.store.hasUnsentRefusal(key === "A" ? "B" : "A")) {
      await this.checkReservationReplay(request);
    }

    const params: RequestParams = {
      request_id: request.requestId,
      user: request.user,
      epoch: request.epoch,
      provider: request.provider,
      limit_amount: request.limit,
      units: parsed.units,
      unit_price: parsed.unitPrice,
      fee: parsed.fee
    };
    if (verified) {
      this.store.clearProvisional(previous.key, request.requestId);
      this.store.recordRequest(key, params, { outcome: "RESERVED", mode: parsed.mode });
    } else if (!previous) {
      if (BigInt(parsed.fee) > BigInt(request.limit)) {
        return this.rejectOverLimit(key, request, params);
      }
      // Persist before the first network call. Neither a lost reserve reply nor
      // an unavailable account snapshot may let a retry change the delivery.
      this.store.recordRequest(key, params, { outcome: "RESERVING", mode: parsed.mode });
    }

    if (!verified) {
      await this.verifyReservation(key, request, previous?.row.outcome === "RESERVED");
    }
    if (!(await this.accountAllowsProgress())) {
      throw new ActorError(
        "UNVERIFIABLE",
        "account, epoch or session is not currently allowed to process this reservation"
      );
    }

    const resultJson = JSON.stringify({
      requestId: request.requestId,
      provider: request.provider,
      units: parsed.units,
      unitPrice: parsed.unitPrice,
      fee: parsed.fee,
      limit: request.limit
    });
    const declining = parsed.mode === "DECLINE";
    const newRow: NewUsageRow = {
      ...params,
      result_json: resultJson,
      state: declining ? "UNSIGNED" : "VERIFYING",
      stage: declining ? "REFUSING" : "DELIVERED",
      mode: parsed.mode,
      notice_reason: declining ? "DECLINED" : null
    };
    this.store.insertUsage(key, newRow);
    if (declining) {
      await this.sendRefusal(key, request.requestId, "DECLINED");
    } else {
      const pending = await this.signOrRefuse(key, this.requireUsage(key, request.requestId));
      if (pending !== null) {
        await this.confirmPending(key, pending, parsed.mode === "DROP_REPLY" ? "drop" : "apply");
      }
    }
    const usage = this.requireUsage(key, request.requestId);
    if (usage.stage === "REFUSING") {
      throw new ActorError("UNVERIFIABLE", "refusal was not acknowledged; recover can retry it");
    }
    return usageOf(usage);
  }

  private sameCall(row: RequestParams, parsed: ValidatedCall): boolean {
    return (
      row.user === this.manifest.user &&
      row.epoch === this.epoch &&
      row.provider === parsed.request.provider &&
      row.limit_amount === parsed.request.limit &&
      row.units === parsed.units &&
      row.unit_price === parsed.unitPrice &&
      row.fee === parsed.fee
    );
  }

  private async matchesPriorReservation(row: RequestDecisionRow, call: ValidatedCall): Promise<boolean> {
    // E may have reserved first, and every CONFLICT reply to D may have been
    // lost. Revision 2 could also have shadowed that reservation with a refusal.
    // C cannot distinguish units/price, so never use it to override those.
    const { request } = call;
    if (row.outcome === "OVER_LIMIT" || row.outcome === "RESERVED") return false;
    if (BigInt(call.fee) > BigInt(request.limit)) return false;
    if (row.outcome === "RESERVING" && row.provider === request.provider && row.limit_amount === request.limit) {
      return false;
    }
    try {
      const found = parseReceipt(await this.gateway.lookup(request.requestId), request.requestId);
      if (found.status !== "RESERVED") return false;
      return (await this.reserveWithRecovery(request)).status === "RESERVED";
    } catch {
      // Without proof of a conflicting prior reservation, keep the stored parameters.
      return false;
    }
  }

  private async verifyReservation(key: ProviderKey, request: Reservation, alreadyReserved: boolean): Promise<void> {
    let reserved: Receipt;
    try {
      reserved = await this.reserveWithRecovery(request);
    } catch (error) {
      const code = errorCode(error);
      // A definitive conflict can refer to E's earlier reservation. Do not
      // let this unsuccessful attempt take ownership of its requestId.
      if (!alreadyReserved && (code === "CONFLICT" || code === "INVALID" || RESERVATION_REJECTIONS.has(code ?? ""))) {
        this.store.clearProvisional(key, request.requestId);
      }
      throw error;
    }
    // A terminal receipt from the full-parameter replay ends the reservation.
    // No delivery happened here, so it must not leave a permanent close blocker.
    if (reserved.status === "EXPIRED" || reserved.status === "CONFIRMED") {
      this.store.clearProvisional(key, request.requestId);
    }
    if (reserved.status === "EXPIRED") {
      throw new ActorError("EXPIRED", "reservation has expired before delivery");
    }
    if (reserved.status !== "RESERVED") {
      throw new ActorError("CONFLICT", `gateway already holds request ${request.requestId} in status ${reserved.status}`);
    }
    if (!alreadyReserved) this.store.markReserved(key, request.requestId);
  }

  private async rejectOverLimit(
    key: ProviderKey,
    request: Reservation,
    params: RequestParams
  ): Promise<never> {
    // Only NOT_FOUND proves this is a new id. Never reserve a new over-limit
    // call just to check its parameters. Existing ids can be replayed safely.
    try {
      parseReceipt(await this.gateway.lookup(request.requestId), request.requestId);
    } catch (error) {
      const code = errorCode(error);
      if (code === "NOT_FOUND") {
        this.store.recordRequest(key, params, { outcome: "OVER_LIMIT", mode: null });
        throw new ActorError("OVER_LIMIT", "computed fee exceeds the reserved limit");
      }
      if (error instanceof ActorError) throw error;
      if (!RESERVATION_REJECTIONS.has(code ?? "")) {
        throw new ActorError("UNVERIFIABLE", "could not rule out an existing reservation");
      }
    }
    // lookup omits the reservation fields. Replaying the full request lets C
    // reject a changed limit or provider and preserves its original decision.
    const existing = await this.reserveWithRecovery(request);
    if (existing.status !== "RESERVED") {
      throw new ActorError("CONFLICT", `request already has status ${existing.status}`);
    }
    this.store.logOverLimit(key, params);
    throw new ActorError("OVER_LIMIT", "computed fee exceeds the reserved limit");
  }

  private async checkReservationReplay(request: Reservation): Promise<void> {
    try {
      parseReceipt(await this.gateway.lookup(request.requestId), request.requestId);
    } catch (error) {
      const code = errorCode(error);
      // A final rejection also has a stored id. Replay to check parameters.
      if (RESERVATION_REJECTIONS.has(code ?? "")) return;
      if (code !== "NOT_FOUND" && !isAmbiguousError(error)) throw error;
      // The other merchant may have declined during a failed reserve attempt.
      const key = resolveProviderKey(request.provider, this.manifest);
      if (this.store.hasUnsentRefusal(key === "A" ? "B" : "A")) {
        throw new ActorError("UNVERIFIABLE", "new reservations paused until refusal is acknowledged");
      }
    }
  }

  private async reserveWithRecovery(request: Reservation): Promise<Receipt> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const result = parseReceipt(await this.gateway.reserve(request), request.requestId);
        return result;
      } catch (error) {
        if (!isAmbiguousError(error)) throw error;
        lastError = error;
        // A lookup can say that an id exists, but it cannot prove that the stored
        // reservation carries this request's full parameters. Treat it as a hint
        // and always send the complete request through reserve again.
        await this.checkReservationReplay(request);
      }
    }
    throw lastError ?? new ActorError("UNVERIFIABLE", "reservation result could not be verified");
  }

  private async signOrRefuse(key: ProviderKey, usage: UsageRow): Promise<PendingTicket | null> {
    if (usage.stage !== "DELIVERED" && usage.stage !== "UNSIGNED") {
      throw new ActorError("INTEGRITY", `usage ${usage.request_id} is not in a signable stage`);
    }
    const checked = this.requireValidUsage(key, usage.request_id);
    const currentUsage = checked.row;
    const client = this.store.getSigningState(key);
    if (client === undefined) {
      throw new ActorError("INTEGRITY", "client signing state is missing");
    }
    if (client.pending_id !== null || client.pending_ticket_json !== null) {
      throw new ActorError("PAIR_PENDING", "a pending ticket already exists for this merchant");
    }
    const progress = this.progressOf(client);
    const nonce = progress.lastNonce + 1n;
    const cumulative = progress.cumulativeAmount + checked.fee;
    if (nonce >= MAX_UINT256 || cumulative >= MAX_UINT256) {
      throw new ActorError("INTEGRITY", "ticket nonce or cumulative amount overflows uint256");
    }
    const voucher: Voucher = {
      user: this.manifest.user,
      provider: currentUsage.provider,
      epoch: this.epoch,
      nonce: nonce.toString(),
      cumulativeAmount: cumulative.toString()
    };
    const hasAcknowledgedRefusal = currentUsage.stage === "UNSIGNED";
    // Once we await the signer, a crash leaves the signature outcome unknown.
    // Record a fallback TIMEOUT before that await. After AWAITING_SIGNATURE,
    // retries must never change the acknowledged reason, regardless of mode.
    if (!hasAcknowledgedRefusal) {
      this.store.setUsageStage(key, usage.request_id, "VERIFYING", "REFUSING", null, "TIMEOUT");
    }
    let signed: Awaited<ReturnType<typeof issueVoucher>>;
    try {
      signed = await issueVoucher(this.manifest, this.session, voucher);
    } catch (error) {
      // A deterministic signer/verification failure did not produce a usable
      // ticket. Put the row back into its previous signable state so correcting
      // the injected signer still allows one normal recovery attempt.
      if (!hasAcknowledgedRefusal) {
        this.store.setUsageStage(
          key,
          usage.request_id,
          currentUsage.state,
          currentUsage.stage,
          currentUsage.error_code,
          currentUsage.notice_reason
        );
      }
      if (error instanceof ActorError) throw error;
      throw new ActorError(
        "INTEGRITY",
        `session signer failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if ("reason" in signed) {
      if (!hasAcknowledgedRefusal) {
        this.store.setUsageStage(key, usage.request_id, "UNSIGNED", "REFUSING", null, signed.reason);
        await this.sendRefusal(key, usage.request_id, signed.reason);
      }
      return null;
    }
    const ticketJson = JSON.stringify(signed.ticket);
    this.store.savePendingTicket(key, currentUsage.request_id, ticketJson, signed.digest);
    this.store.saveSigningState(key, {
      user: this.manifest.user,
      epoch: this.epoch,
      provider: currentUsage.provider,
      last_nonce: voucher.nonce,
      cumulative_amount: voucher.cumulativeAmount,
      pending_id: currentUsage.request_id,
      pending_ticket_json: ticketJson
    });
    return {
      id: currentUsage.request_id,
      ticket: signed.ticket,
      ticketJson,
      digest: signed.digest,
      fee: currentUsage.fee
    };
  }

  private async confirmPending(
    key: ProviderKey,
    pending: PendingTicket,
    intent: "apply" | "drop"
  ): Promise<void> {
    this.requireValidUsage(key, pending.id);
    let receipt: Receipt;
    try {
      const response = await this.gateway.confirm(pending.id, {
        fee: pending.fee,
        ticket: pending.ticket
      });
      // DROP_REPLY waits for the real call but deliberately discards every
      // successful response field. In particular, its digest must not decide
      // the local state; only a later recovery lookup may do that.
      if (intent === "drop") return;
      receipt = parseReceipt(response, pending.id);
    } catch (error) {
      if (error instanceof ActorError) throw error;
      if (isAmbiguousError(error)) return;
      if (isTicketError(error)) {
        const code = errorCode(error) ?? "CONFIRM_ERROR";
        this.markAnomaly(key, pending.id, code, {
          message: error instanceof Error ? error.message : String(error)
        });
      }
      throw error;
    }

    if (receipt.status !== "CONFIRMED") {
      this.markAnomaly(key, pending.id, "BAD_CONFIRM_RECEIPT", { status: receipt.status });
      throw new ActorError("INTEGRITY", "confirm did not return a CONFIRMED receipt");
    }
    if (receipt.digest !== pending.digest) {
      this.markAnomaly(key, pending.id, "DIGEST_MISMATCH", {
        expected: pending.digest,
        actual: receipt.digest
      });
      throw new ActorError("INTEGRITY", "gateway digest does not match the locally signed ticket");
    }

    this.finalizeAccepted(key, pending);
  }

  private finalizeAccepted(key: ProviderKey, pending: PendingTicket): void {
    const checked = this.requireValidUsage(key, pending.id);
    if (checked.row.fee !== pending.fee) {
      this.markAnomaly(key, pending.id, "DELIVERY_CHANGED", {
        expected: pending.fee,
        actual: checked.row.fee
      });
      throw new ActorError("INTEGRITY", "delivery evidence changed while confirming the ticket");
    }
    this.store.acceptPendingTicket(key, pending.id, pending.digest, pending.ticketJson);
    const accepted = this.store.getTicketSlot(key);
    if (
      accepted === undefined ||
      accepted.accepted_id !== pending.id ||
      accepted.accepted_digest !== pending.digest ||
      accepted.pending_id !== null
    ) {
      throw new ActorError("INTEGRITY", "accepted ticket slot is inconsistent after confirmation");
    }
    if (accepted.accepted_id === null || accepted.accepted_ticket_json === null) {
      throw new ActorError("INTEGRITY", "accepted ticket is missing after confirmation");
    }
    const stored = this.decodeStoredTicket(
      key,
      accepted.accepted_id,
      accepted.accepted_ticket_json,
      accepted.accepted_digest
    );
    this.store.saveSigningState(key, {
      user: this.manifest.user,
      epoch: this.epoch,
      provider: stored.ticket.voucher.provider,
      last_nonce: stored.ticket.voucher.nonce,
      cumulative_amount: stored.ticket.voucher.cumulativeAmount,
      pending_id: null,
      pending_ticket_json: null
    });
  }

  private async recoverLocked(key: ProviderKey, usage: UsageRow): Promise<Usage> {
    if (usage.stage === "ACCEPTED") return usageOf(usage);
    if (usage.stage === "ANOMALY") {
      throw new ActorError("ANOMALY", `request ${usage.request_id} is waiting for manual review`);
    }
    if (usage.stage === "EXPIRED") {
      throw new ActorError("EXPIRED", `request ${usage.request_id} has expired`);
    }
    this.requireValidUsage(key, usage.request_id);

    let receipt: Receipt;
    try {
      receipt = parseReceipt(await this.gateway.lookup(usage.request_id), usage.request_id);
    } catch (error) {
      if (error instanceof ActorError) throw error;
      if (errorCode(error) === "NOT_FOUND") {
        throw new ActorError("NOT_FOUND", "gateway has no reservation for this requestId");
      }
      if (isAmbiguousError(error)) return usageOf(usage);
      throw error;
    }

    if (receipt.status === "CONFIRMED") {
      const pending = await this.pendingForRecovery(key, usage);
      if (pending === null) {
        this.markAnomaly(key, usage.request_id, "UNEXPECTED_CONFIRMED", {
          message: "gateway reports CONFIRMED but no local pending ticket exists"
        });
        throw new ActorError("INTEGRITY", "gateway reports CONFIRMED without a local pending ticket");
      }
      if (pending.digest !== receipt.digest) {
        this.markAnomaly(key, usage.request_id, "DIGEST_MISMATCH", {
          expected: pending.digest,
          actual: receipt.digest
        });
        throw new ActorError("INTEGRITY", "gateway digest does not match the stored pending ticket");
      }
      this.finalizeAccepted(key, pending);
      return usageOf(this.requireUsage(key, usage.request_id));
    }

    if (receipt.status === "EXPIRED") {
      this.store.setUsageStage(key, usage.request_id, usage.state, "EXPIRED", "EXPIRED");
      throw new ActorError("EXPIRED", "gateway reports that this reservation has expired");
    }

    if (usage.stage === "TICKETED") {
      const pending = await this.pendingForRecovery(key, usage);
      if (pending === null) {
        throw new ActorError("INTEGRITY", "ticketed usage is missing its pending ticket");
      }
      if (!(await this.accountAllowsProgress())) return usageOf(usage);
      await this.confirmPending(key, pending, "apply");
      return usageOf(this.requireUsage(key, usage.request_id));
    }

    let current = usage;
    let refusalVerified = receipt.status === "AWAITING_SIGNATURE";
    const legacyDecline =
      current.mode === "DECLINE" && current.stage === "DELIVERED";
    if (current.stage === "REFUSING" || legacyDecline) {
      let reason: NoticeReason;
      if (current.mode === "DECLINE") {
        reason = "DECLINED";
      } else if (
        current.notice_reason === "DECLINED" ||
        current.notice_reason === "TIMEOUT"
      ) {
        reason = current.notice_reason;
      } else {
        this.markAnomaly(key, current.request_id, "MISSING_NOTICE_REASON", {
          stage: current.stage,
          mode: current.mode
        });
        throw new ActorError("INTEGRITY", "refusing request has no persisted notice reason");
      }
      if (legacyDecline || current.state !== "UNSIGNED" || current.notice_reason === null) {
        this.store.setUsageStage(
          key,
          current.request_id,
          "UNSIGNED",
          "REFUSING",
          null,
          reason
        );
        current = this.requireUsage(key, current.request_id);
      }
      if (refusalVerified) {
        this.store.setUsageStage(key, current.request_id, "UNSIGNED", "UNSIGNED");
        current = this.requireUsage(key, current.request_id);
      } else {
        const outcome = await this.sendRefusal(key, current.request_id, reason);
        current = this.requireUsage(key, current.request_id);
        if (outcome === "uncertain") return usageOf(current);
        refusalVerified = true;
      }
    }

    // Older DECLINE rows (and an old interrupted transition) can say UNSIGNED
    // while the gateway still has RESERVED. Re-establish the refusal notice
    // before allowing any new signature.
    if (
      current.mode === "DECLINE" &&
      current.stage === "UNSIGNED" &&
      !refusalVerified
    ) {
      this.store.setUsageStage(
        key,
        current.request_id,
        "UNSIGNED",
        "REFUSING",
        null,
        "DECLINED"
      );
      const outcome = await this.sendRefusal(key, current.request_id, "DECLINED");
      current = this.requireUsage(key, current.request_id);
      if (outcome === "uncertain") return usageOf(current);
    }

    if (current.stage !== "DELIVERED" && current.stage !== "UNSIGNED") {
      throw new ActorError("INTEGRITY", `cannot recover request in stage ${current.stage}`);
    }
    if (!(await this.accountAllowsProgress())) return usageOf(current);

    const pending = await this.signOrRefuse(key, current);
    if (pending !== null) await this.confirmPending(key, pending, "apply");
    return usageOf(this.requireUsage(key, current.request_id));
  }

  private async pendingForRecovery(key: ProviderKey, usage: UsageRow): Promise<PendingTicket | null> {
    const slot = this.store.getTicketSlot(key);
    if (slot === undefined || slot.pending_id === null) return null;
    if (slot.pending_id !== usage.request_id) {
      throw new ActorError("INTEGRITY", "pending ticket belongs to a different usage row");
    }
    if (slot.pending_ticket_json === null || slot.pending_digest === null) {
      throw new ActorError("INTEGRITY", "pending ticket slot is incomplete");
    }
    const stored = this.decodeStoredTicket(
      key,
      slot.pending_id,
      slot.pending_ticket_json,
      slot.pending_digest
    );
    return { ...stored, fee: usage.fee };
  }

  private async sendRefusal(
    key: ProviderKey,
    requestId: string,
    reason: NoticeReason
  ): Promise<"refused" | "uncertain"> {
    let receipt: Receipt;
    try {
      receipt = parseReceipt(
        await this.gateway.refuse(requestId, { reason }),
        requestId
      );
    } catch (error) {
      if (error instanceof ActorError) throw error;
      if (isAmbiguousError(error)) return "uncertain";
      throw error;
    }

    if (receipt.status === "AWAITING_SIGNATURE") {
      this.store.setUsageStage(key, requestId, "UNSIGNED", "UNSIGNED", null);
      return "refused";
    }
    if (receipt.status === "EXPIRED") {
      this.store.setUsageStage(key, requestId, "UNSIGNED", "EXPIRED", "EXPIRED");
      throw new ActorError("EXPIRED", "gateway reports that this reservation has expired");
    }
    if (receipt.status === "CONFIRMED") {
      this.markAnomaly(key, requestId, "REFUSE_CONFIRMED", {
        message: "gateway says the request is already confirmed"
      });
      throw new ActorError("INTEGRITY", "gateway reports CONFIRMED while recording a refusal");
    }
    throw new ActorError("INTEGRITY", `unexpected refuse receipt status ${receipt.status}`);
  }

  private async accountAllowsProgress(): Promise<boolean> {
    let account: unknown;
    try {
      account = await this.gateway.account(this.manifest.user);
    } catch (error) {
      if (isAmbiguousError(error)) return false;
      throw error;
    }
    if (!isRecord(account)) throw new ActorError("INTEGRITY", "gateway account response is malformed");
    if (
      typeof account.user !== "string" ||
      typeof account.session !== "string" ||
      typeof account.runId !== "string" ||
      typeof account.epoch !== "string" ||
      typeof account.phase !== "string" ||
      typeof account.gate !== "string"
    ) {
      throw new ActorError("INTEGRITY", "gateway account response is missing identity fields");
    }
    let accountUser: string;
    let accountSession: string;
    try {
      accountUser = normalizeAddress(account.user, "account.user");
      accountSession = normalizeAddress(account.session, "account.session");
    } catch {
      throw new ActorError("INTEGRITY", "gateway account response has malformed addresses");
    }
    if (accountUser !== this.manifest.user) {
      throw new ActorError("INTEGRITY", "gateway account response belongs to a different user");
    }
    if (
      account.runId !== this.manifest.runId ||
      account.epoch !== this.epoch ||
      accountSession !== this.manifest.session
    ) {
      return false;
    }
    if (account.phase !== "ACTIVE") return false;
    return account.gate === "OPEN" || account.gate === "PAUSED" || account.gate === "CLOSING";
  }

  private requireValidUsage(key: ProviderKey, requestId: string): { row: UsageRow; fee: bigint } {
    const row = this.requireUsage(key, requestId);
    const problem = deliveryEvidenceProblem(row, this.manifest, this.epoch);
    if (problem !== null) {
      this.markAnomaly(key, requestId, "INVALID_DELIVERY_EVIDENCE", { message: problem });
      throw new ActorError(
        "INTEGRITY",
        `stored delivery evidence for ${requestId} is inconsistent: ${problem}`
      );
    }
    return { row, fee: BigInt(row.fee) };
  }

  private markAnomaly(key: ProviderKey, requestId: string, code: string, detail: unknown): void {
    const current = this.store.getUsage(key, requestId);
    if (current === undefined) return;
    this.store.setUsageStage(key, requestId, current.state, "ANOMALY", code);
    this.store.recordAnomaly(key, requestId, code, detail);
  }

  private progressOf(client: SigningStateRow): Progress {
    return {
      lastNonce: storedUint(client.last_nonce, "signing_state.last_nonce"),
      cumulativeAmount: storedUint(client.cumulative_amount, "signing_state.cumulative_amount")
    };
  }

  private parseClientPending(key: ProviderKey, client: SigningStateRow): SignedVoucher {
    if (client.pending_id === null || client.pending_ticket_json === null) {
      throw new ActorError("INTEGRITY", "client pending fields are incomplete");
    }
    try {
      return parseSignedVoucher(JSON.parse(client.pending_ticket_json));
    } catch {
      throw new ActorError("INTEGRITY", `client pending ticket for ${key} is malformed`);
    }
  }

  private decodeStoredTicket(
    key: ProviderKey,
    id: string,
    ticketJson: string | null,
    digestValue: string | null
  ): StoredTicket {
    if (ticketJson === null || digestValue === null) {
      throw new ActorError("INTEGRITY", `${key} has an incomplete stored ticket`);
    }
    let ticket: SignedVoucher;
    try {
      ticket = parseSignedVoucher(JSON.parse(ticketJson));
    } catch {
      throw new ActorError("INTEGRITY", `${key} stored ticket is malformed`);
    }
    if (
      ticket.voucher.user !== this.manifest.user ||
      ticket.voucher.provider !== providerAddress(this.manifest, key) ||
      ticket.voucher.epoch !== this.epoch
    ) {
      throw new ActorError("INTEGRITY", `${key} stored ticket is bound to a different user/provider/epoch`);
    }
    if (storedUint(ticket.voucher.nonce, "ticket nonce") < 1n) {
      throw new ActorError("INTEGRITY", `${key} stored ticket has nonce 0`);
    }
    if (storedUint(ticket.voucher.cumulativeAmount, "ticket cumulativeAmount") < 1n) {
      throw new ActorError("INTEGRITY", `${key} stored ticket has non-positive cumulative amount`);
    }
    let digest: string;
    try {
      digest = normalizeDigest(digestValue, `${key} stored ticket digest`);
    } catch {
      throw new ActorError("INTEGRITY", `${key} stored ticket digest is malformed`);
    }
    let actual: string;
    try {
      actual = voucherDigestOf(this.manifest, ticket);
    } catch {
      throw new ActorError("INTEGRITY", `${key} stored ticket signature is invalid`);
    }
    if (actual !== digest) {
      throw new ActorError("INTEGRITY", `${key} stored ticket digest does not match its contents`);
    }
    return { id, ticket, ticketJson, digest };
  }

  private readAccepted(key: ProviderKey): StoredTicket | null {
    const slot = this.store.getTicketSlot(key);
    if (slot === undefined || slot.accepted_id === null) return null;
    if (slot.accepted_ticket_json === null || slot.accepted_digest === null) {
      throw new ActorError("INTEGRITY", `${key} accepted ticket slot is incomplete`);
    }
    const accepted = this.decodeStoredTicket(
      key,
      slot.accepted_id,
      slot.accepted_ticket_json,
      slot.accepted_digest
    );
    const usage = this.store.getUsage(key, accepted.id);
    if (
      usage === undefined ||
      usage.state !== "ACCEPTED" ||
      usage.stage !== "ACCEPTED" ||
      usage.user !== this.manifest.user ||
      usage.epoch !== this.epoch ||
      usage.provider !== accepted.ticket.voucher.provider
    ) {
      throw new ActorError("INTEGRITY", `${key} accepted ticket has no matching accepted usage`);
    }
    return accepted;
  }

  private reconcileProvider(key: ProviderKey): UsageRow | undefined {
    const slot = this.store.getTicketSlot(key);
    let accepted: StoredTicket | null = null;
    let pending: StoredTicket | null = null;
    if (slot !== undefined) {
      if (slot.accepted_id === null) {
        if (slot.accepted_ticket_json !== null || slot.accepted_digest !== null) {
          throw new ActorError("INTEGRITY", `${key} accepted ticket slot is incomplete`);
        }
      } else {
        accepted = this.decodeStoredTicket(
          key,
          slot.accepted_id,
          slot.accepted_ticket_json,
          slot.accepted_digest
        );
      }
      if (slot.pending_id === null) {
        if (slot.pending_ticket_json !== null || slot.pending_digest !== null) {
          throw new ActorError("INTEGRITY", `${key} pending ticket slot is incomplete`);
        }
      } else {
        pending = this.decodeStoredTicket(
          key,
          slot.pending_id,
          slot.pending_ticket_json,
          slot.pending_digest
        );
      }
    }

    const rows = this.store.listUsage(key, this.manifest.user, this.epoch);
    let acceptedSum = 0n;
    let unresolved: UsageRow | undefined;
    for (const row of rows) {
      if (row.user !== this.manifest.user || row.epoch !== this.epoch) {
        throw new ActorError("INTEGRITY", `${key} contains a usage row for another user/epoch`);
      }
      if (row.provider !== providerAddress(this.manifest, key)) {
        throw new ActorError("INTEGRITY", `${key} contains a usage row for another provider`);
      }
      if (row.state === "ACCEPTED" && row.stage !== "ACCEPTED") {
        throw new ActorError("INTEGRITY", `${key} has an inconsistent accepted usage state`);
      }
      if (row.state !== "ACCEPTED" && row.stage === "ACCEPTED") {
        throw new ActorError("INTEGRITY", `${key} has an accepted stage without accepted state`);
      }
      if (row.state === "ACCEPTED") {
        acceptedSum += storedUint(row.fee, "usage fee");
      } else if (row.state !== "VERIFYING" && row.state !== "UNSIGNED") {
        throw new ActorError("INTEGRITY", `${key} usage row has an unknown state`);
      } else {
        unresolved ??= row;
      }
    }

    if (accepted !== null) {
      const usage = this.store.getUsage(key, accepted.id);
      if (
        usage === undefined ||
        usage.state !== "ACCEPTED" ||
        usage.stage !== "ACCEPTED" ||
        usage.provider !== accepted.ticket.voucher.provider
      ) {
        throw new ActorError("INTEGRITY", `${key} accepted ticket has no accepted usage row`);
      }
      if (acceptedSum !== storedUint(accepted.ticket.voucher.cumulativeAmount, "accepted cumulative")) {
        throw new ActorError("INTEGRITY", `${key} accepted ticket does not match accepted usage totals`);
      }
    } else if (acceptedSum !== 0n) {
      throw new ActorError("INTEGRITY", `${key} has accepted usage rows but no accepted ticket`);
    }

    if (pending !== null) {
      const usage = this.store.getUsage(key, pending.id);
      if (
        usage === undefined ||
        usage.state !== "VERIFYING" ||
        !PENDING_TERMINAL_STAGES.has(usage.stage)
      ) {
        throw new ActorError("INTEGRITY", `${key} pending ticket has no matching pending usage row`);
      }
      const baseNonce = accepted === null ? 0n : storedUint(accepted.ticket.voucher.nonce, "accepted nonce");
      const baseCumulative =
        accepted === null ? 0n : storedUint(accepted.ticket.voucher.cumulativeAmount, "accepted cumulative");
      const pendingNonce = storedUint(pending.ticket.voucher.nonce, "pending nonce");
      const pendingCumulative = storedUint(
        pending.ticket.voucher.cumulativeAmount,
        "pending cumulative"
      );
      if (pendingNonce !== baseNonce + 1n) {
        throw new ActorError("INTEGRITY", `${key} pending ticket nonce is not the next nonce`);
      }
      if (pendingCumulative !== baseCumulative + storedUint(usage.fee, "pending fee")) {
        throw new ActorError("INTEGRITY", `${key} pending ticket amount is not the accepted total plus its fee`);
      }
    } else {
      const ticketed = rows.find((row) => row.stage === "TICKETED");
      if (ticketed !== undefined) {
        throw new ActorError("INTEGRITY", `${key} has ticketed usage without a pending ticket`);
      }
    }

    const baseNonce = accepted === null ? 0n : storedUint(accepted.ticket.voucher.nonce, "accepted nonce");
    const baseCumulative =
      accepted === null ? 0n : storedUint(accepted.ticket.voucher.cumulativeAmount, "accepted cumulative");
    const client = this.store.getSigningState(key);
    let desired: SigningStateRow | null = null;

    if (client === undefined) {
      desired =
        pending === null
          ? {
              user: this.manifest.user,
              epoch: this.epoch,
              provider: providerAddress(this.manifest, key),
              last_nonce: baseNonce.toString(),
              cumulative_amount: baseCumulative.toString(),
              pending_id: null,
              pending_ticket_json: null
            }
          : {
              user: this.manifest.user,
              epoch: this.epoch,
              provider: providerAddress(this.manifest, key),
              last_nonce: pending.ticket.voucher.nonce,
              cumulative_amount: pending.ticket.voucher.cumulativeAmount,
              pending_id: pending.id,
              pending_ticket_json: pending.ticketJson
            };
    } else {
      if (client.user !== this.manifest.user || client.epoch !== this.epoch) {
        throw new ActorError("INTEGRITY", `${key} client signing state has the wrong user/epoch`);
      }
      if (client.provider !== providerAddress(this.manifest, key)) {
        throw new ActorError("INTEGRITY", `${key} client signing state has the wrong provider`);
      }
      const progress = this.progressOf(client);
      if (client.pending_id === null && client.pending_ticket_json !== null) {
        throw new ActorError("INTEGRITY", `${key} client pending ticket is incomplete`);
      }
      if (client.pending_id !== null && client.pending_ticket_json === null) {
        throw new ActorError("INTEGRITY", `${key} client pending ticket is incomplete`);
      }

      if (pending !== null) {
        if (client.pending_id !== null) {
          const clientTicket = this.parseClientPending(key, client);
          if (client.pending_id !== pending.id || !sameTicket(clientTicket, pending.ticket)) {
            throw new ActorError("INTEGRITY", `${key} client and provider pending tickets differ`);
          }
          if (
            progress.lastNonce !== storedUint(pending.ticket.voucher.nonce, "pending nonce") ||
            progress.cumulativeAmount !==
              storedUint(pending.ticket.voucher.cumulativeAmount, "pending cumulative")
          ) {
            throw new ActorError("INTEGRITY", `${key} client progress does not match its pending ticket`);
          }
        } else {
          if (progress.lastNonce !== baseNonce || progress.cumulativeAmount !== baseCumulative) {
            throw new ActorError("INTEGRITY", `${key} client progress is not at the accepted baseline`);
          }
          desired = {
            user: this.manifest.user,
            epoch: this.epoch,
            provider: providerAddress(this.manifest, key),
            last_nonce: pending.ticket.voucher.nonce,
            cumulative_amount: pending.ticket.voucher.cumulativeAmount,
            pending_id: pending.id,
            pending_ticket_json: pending.ticketJson
          };
        }
      } else if (client.pending_id !== null) {
        if (accepted !== null && client.pending_id === accepted.id) {
          const clientTicket = this.parseClientPending(key, client);
          if (
            !sameTicket(clientTicket, accepted.ticket) ||
            progress.lastNonce !== baseNonce ||
            progress.cumulativeAmount !== baseCumulative
          ) {
            throw new ActorError("INTEGRITY", `${key} client pending ticket does not match the accepted ticket`);
          }
          desired = {
            user: this.manifest.user,
            epoch: this.epoch,
            provider: providerAddress(this.manifest, key),
            last_nonce: baseNonce.toString(),
            cumulative_amount: baseCumulative.toString(),
            pending_id: null,
            pending_ticket_json: null
          };
        } else {
          throw new ActorError("INTEGRITY", `${key} client has a pending ticket with no provider record`);
        }
      } else if (progress.lastNonce !== baseNonce || progress.cumulativeAmount !== baseCumulative) {
        throw new ActorError("INTEGRITY", `${key} client progress does not match the accepted baseline`);
      }
    }

    if (desired !== null) this.store.saveSigningState(key, desired);
    return unresolved;
  }

  private requireUsage(key: ProviderKey, requestId: string): UsageRow {
    const row = this.store.getUsage(key, requestId);
    if (row === undefined) {
      throw new ActorError("INTEGRITY", `missing usage row ${requestId} in ${key}.sqlite`);
    }
    return row;
  }
}
