import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Wallet, verifyTypedData } from "ethers";
import type {
  Account,
  Address,
  Call,
  Gateway,
  Manifest,
  Preparation,
  Receipt,
  Reservation,
  SignedVoucher,
  UInt
} from "../../protocol/v1.ts";
import { GatewayError } from "../../protocol/http.ts";
import { domain, uint, voucherDigest, voucherTypes } from "../../protocol/typed.ts";
import { createActors, type ActorHandle } from "../index.ts";

const TEST_ROOT =
  process.env.ACTORS_TEST_TMP ?? join(tmpdir(), "ai-api-settlement-actors-tests");

type TestWallet = ReturnType<typeof Wallet.createRandom>;

export type GatewayCalls = {
  reserve: number;
  confirm: number;
  lookup: number;
  refuse: number;
  account: number;
  prepareClose: number;
};

export type GatewayTrace = {
  attempts: GatewayCalls;
  events: string[];
  reserveInputs: Reservation[];
  refuseInputs: Array<{ requestId: string; reason: "DECLINED" | "TIMEOUT" }>;
};

type LedgerEntry = { nonce: bigint; total: bigint };
type PairKey = string;

function pairKey(request: Pick<Reservation, "user" | "epoch" | "provider">): PairKey {
  return `${request.user}:${request.epoch}:${request.provider}`;
}

function sameReservation(a: Reservation, b: Reservation): boolean {
  return (
    a.requestId === b.requestId &&
    a.user === b.user &&
    a.epoch === b.epoch &&
    a.provider === b.provider &&
    a.limit === b.limit
  );
}

function receiptCopy(receipt: Receipt): Receipt {
  return receipt.status === "CONFIRMED"
    ? { requestId: receipt.requestId, status: "CONFIRMED", digest: receipt.digest }
    : { requestId: receipt.requestId, status: receipt.status, digest: null };
}

/**
 * Small in-memory gateway used only by D's module tests. It checks signatures,
 * nonce continuity and cumulative increase so the actor cannot pass by accident.
 */
export class MemoryGateway implements Gateway {
  readonly manifest: Manifest;
  readonly epoch: UInt;
  readonly requests = new Map<string, Reservation>();
  readonly receipts = new Map<string, Receipt>();
  readonly ledger = new Map<PairKey, LedgerEntry>();
  readonly calls: GatewayCalls = {
    reserve: 0,
    confirm: 0,
    lookup: 0,
    refuse: 0,
    account: 0,
    prepareClose: 0
  };
  phase: Account["phase"] = "ACTIVE";
  gate: Account["gate"] = "OPEN";

  constructor(manifest: Manifest, epoch: UInt) {
    this.manifest = manifest;
    this.epoch = epoch;
  }

  resetCalls(): void {
    for (const key of Object.keys(this.calls) as Array<keyof GatewayCalls>) this.calls[key] = 0;
  }

  setPhase(phase: Account["phase"], gate: Account["gate"] = "FROZEN"): void {
    this.phase = phase;
    this.gate = gate;
  }

  receiptOf(requestId: string): Receipt | undefined {
    const receipt = this.receipts.get(requestId);
    return receipt === undefined ? undefined : receiptCopy(receipt);
  }

  private requireReceipt(requestId: string): Receipt {
    const receipt = this.receipts.get(requestId);
    if (receipt === undefined) throw new GatewayError("NOT_FOUND", "request not found");
    return receipt;
  }

  private refreshGate(): void {
    const awaiting = [...this.receipts.values()].some((receipt) => receipt.status === "AWAITING_SIGNATURE");
    if (!awaiting && this.phase === "ACTIVE") this.gate = "OPEN";
  }

  async reserve(input: Reservation): Promise<Receipt> {
    this.calls.reserve += 1;
    const existing = this.requests.get(input.requestId);
    if (existing !== undefined) {
      if (!sameReservation(existing, input)) {
        throw new GatewayError("CONFLICT", "requestId already has different reservation parameters");
      }
      return receiptCopy(this.requireReceipt(input.requestId));
    }
    if (this.phase !== "ACTIVE" || this.gate !== "OPEN") {
      throw new GatewayError("NOT_OPEN", "account is not open for new reservations");
    }
    this.requests.set(input.requestId, { ...input });
    const receipt: Receipt = { requestId: input.requestId, status: "RESERVED", digest: null };
    this.receipts.set(input.requestId, receipt);
    return receiptCopy(receipt);
  }

  async confirm(
    id: string,
    input: { fee: string; ticket: SignedVoucher }
  ): Promise<Receipt> {
    this.calls.confirm += 1;
    const request = this.requests.get(id);
    if (request === undefined) throw new GatewayError("NOT_FOUND", "request not found");
    const receipt = this.requireReceipt(id);

    let digest: string;
    try {
      digest = voucherDigest(this.manifest, input.ticket.voucher).toLowerCase();
    } catch {
      throw new GatewayError("BAD_TICKET", "ticket has malformed voucher fields");
    }

    if (receipt.status === "CONFIRMED") {
      if (receipt.digest === digest) return receiptCopy(receipt);
      throw new GatewayError("CONFLICT", "request is already confirmed with a different ticket");
    }
    if (receipt.status === "EXPIRED") {
      throw new GatewayError("NOT_OPEN", "request has expired");
    }
    if (this.phase !== "ACTIVE") {
      throw new GatewayError("NOT_OPEN", "account is no longer active");
    }

    const voucher = input.ticket.voucher;
    let recovered: string;
    try {
      recovered = verifyTypedData(
        domain(this.manifest),
        voucherTypes,
        voucher,
        input.ticket.signature
      ).toLowerCase();
    } catch {
      throw new GatewayError("BAD_TICKET", "ticket signature cannot be verified");
    }
    if (
      recovered !== this.manifest.session.toLowerCase() ||
      voucher.user.toLowerCase() !== request.user.toLowerCase() ||
      voucher.provider.toLowerCase() !== request.provider.toLowerCase() ||
      voucher.epoch !== request.epoch
    ) {
      throw new GatewayError("BAD_TICKET", "ticket does not match the reservation identity");
    }

    let fee: bigint;
    let nonce: bigint;
    let cumulative: bigint;
    try {
      fee = uint(input.fee);
      nonce = uint(voucher.nonce);
      cumulative = uint(voucher.cumulativeAmount);
    } catch {
      throw new GatewayError("INVALID", "fee or ticket amounts are not canonical uint256");
    }
    if (fee <= 0n || fee > uint(request.limit)) {
      throw new GatewayError("INVALID", "fee is outside the reserved limit");
    }

    const ledgerKey = pairKey(request);
    const previous = this.ledger.get(ledgerKey) ?? { nonce: 0n, total: 0n };
    if (nonce !== previous.nonce + 1n || cumulative !== previous.total + fee) {
      throw new GatewayError("BAD_TICKET", "ticket nonce or cumulative increment is not continuous");
    }

    this.ledger.set(ledgerKey, { nonce, total: cumulative });
    const confirmed: Receipt = { requestId: id, status: "CONFIRMED", digest };
    this.receipts.set(id, confirmed);
    this.refreshGate();
    return receiptCopy(confirmed);
  }

  async lookup(id: string): Promise<Receipt> {
    this.calls.lookup += 1;
    return receiptCopy(this.requireReceipt(id));
  }

  async refuse(
    id: string,
    input: { reason: "DECLINED" | "TIMEOUT" }
  ): Promise<Receipt> {
    this.calls.refuse += 1;
    if (input.reason !== "DECLINED" && input.reason !== "TIMEOUT") {
      throw new GatewayError("INVALID", "unknown refusal reason");
    }
    const receipt = this.requireReceipt(id);
    if (receipt.status === "CONFIRMED") {
      throw new GatewayError("CONFLICT", "a confirmed request cannot be refused");
    }
    if (receipt.status === "EXPIRED") return receiptCopy(receipt);
    if (receipt.status === "RESERVED") {
      const updated: Receipt = { requestId: id, status: "AWAITING_SIGNATURE", digest: null };
      this.receipts.set(id, updated);
      this.gate = "PAUSED";
      return receiptCopy(updated);
    }
    this.gate = "PAUSED";
    return receiptCopy(receipt);
  }

  private registeredFor(provider: string): bigint {
    let total = 0n;
    for (const [key, entry] of this.ledger) {
      if (key.startsWith(`${this.manifest.user}:${this.epoch}:`) && key.endsWith(`:${provider}`)) {
        total = entry.total;
      }
    }
    return total;
  }

  async account(user: Address): Promise<Account> {
    this.calls.account += 1;
    if (user.toLowerCase() !== this.manifest.user.toLowerCase()) {
      throw new GatewayError("INVALID", "unknown account");
    }
    return {
      user: this.manifest.user,
      blockNumber: "1",
      epoch: this.epoch,
      session: this.manifest.session,
      phase: this.phase,
      deadline: "0",
      balance: "10000",
      settledA: "0",
      settledB: "0",
      runId: this.manifest.runId,
      registeredA: this.registeredFor(this.manifest.providerA).toString(),
      registeredB: this.registeredFor(this.manifest.providerB).toString(),
      reserved: "0",
      available: this.gate === "OPEN" ? "10000" : null,
      gate: this.gate
    };
  }

  async prepareClose(_user: Address, _epoch: UInt): Promise<Preparation> {
    this.calls.prepareClose += 1;
    throw new Error("actors must not call prepareClose; that belongs to E and C");
  }
}

export function wrapGateway(base: Gateway, overrides: Partial<Gateway>): Gateway {
  return {
    reserve: (input) => base.reserve(input),
    confirm: (id, input) => base.confirm(id, input),
    lookup: (id) => base.lookup(id),
    refuse: (id, input) => base.refuse(id, input),
    account: (user) => base.account(user),
    prepareClose: (user, epoch) => base.prepareClose(user, epoch),
    ...overrides
  };
}

export function traceGateway(base: Gateway): { gateway: Gateway; trace: GatewayTrace } {
  const trace: GatewayTrace = {
    attempts: {
      reserve: 0,
      confirm: 0,
      lookup: 0,
      refuse: 0,
      account: 0,
      prepareClose: 0
    },
    events: [],
    reserveInputs: [],
    refuseInputs: []
  };
  const gateway: Gateway = {
    reserve: async (input) => {
      trace.attempts.reserve += 1;
      trace.events.push("reserve");
      trace.reserveInputs.push(structuredClone(input));
      return base.reserve(input);
    },
    confirm: async (id, input) => {
      trace.attempts.confirm += 1;
      trace.events.push("confirm");
      return base.confirm(id, input);
    },
    lookup: async (id) => {
      trace.attempts.lookup += 1;
      trace.events.push("lookup");
      return base.lookup(id);
    },
    refuse: async (id, input) => {
      trace.attempts.refuse += 1;
      trace.events.push(`refuse:${input.reason}`);
      trace.refuseInputs.push({ requestId: id, reason: input.reason });
      return base.refuse(id, input);
    },
    account: async (user) => {
      trace.attempts.account += 1;
      trace.events.push("account");
      return base.account(user);
    },
    prepareClose: async (user, epoch) => {
      trace.attempts.prepareClose += 1;
      trace.events.push("prepareClose");
      return base.prepareClose(user, epoch);
    }
  };
  return { gateway, trace };
}

export function offlineGateway(): Gateway {
  const fail = async (): Promise<never> => {
    throw new Error("gateway is offline");
  };
  return {
    reserve: fail,
    confirm: fail,
    lookup: fail,
    refuse: fail,
    account: fail,
    prepareClose: fail
  };
}

export function networkError(message = "socket hang up"): Error {
  return Object.assign(new Error(message), { code: "ECONNRESET" });
}

export type FixtureOptions = {
  manifest?: Partial<Manifest>;
  epoch?: UInt;
};

export class ActorFixture {
  readonly manifest: Manifest;
  readonly epoch: UInt;
  readonly dataDir: string;
  readonly user: TestWallet;
  readonly session: TestWallet;
  readonly providerA: TestWallet;
  readonly providerB: TestWallet;
  readonly gateway: MemoryGateway;
  actors!: ActorHandle;
  private seq = 0;

  constructor(epoch: UInt, dataDir: string, manifestOverrides: Partial<Manifest> = {}) {
    this.epoch = epoch;
    this.dataDir = dataDir;
    this.user = Wallet.createRandom();
    this.session = Wallet.createRandom();
    this.providerA = Wallet.createRandom();
    this.providerB = Wallet.createRandom();
    this.manifest = {
      runId: "actors-test",
      chainId: "31337",
      token: Wallet.createRandom().address,
      vault: Wallet.createRandom().address,
      startBlock: "1",
      user: this.user.address,
      session: this.session.address,
      providerA: this.providerA.address,
      providerB: this.providerB.address,
      ...manifestOverrides
    };
    this.gateway = new MemoryGateway(this.manifest, epoch);
  }

  depsFor(gateway: Gateway = this.gateway, manifest: Manifest = this.manifest) {
    return {
      manifest,
      epoch: this.epoch,
      gateway,
      dataDir: this.dataDir,
      session: this.session,
      providers: { A: this.providerA, B: this.providerB }
    };
  }

  async open(gateway: Gateway = this.gateway): Promise<ActorHandle> {
    this.actors = await createActors(this.depsFor(gateway));
    return this.actors;
  }

  async reopen(gateway: Gateway = this.gateway): Promise<ActorHandle> {
    await this.actors.close();
    return this.open(gateway);
  }

  nextRequestId(prefix = "req"): string {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  provider(key: "A" | "B"): string {
    return key === "A" ? this.manifest.providerA : this.manifest.providerB;
  }

  call(
    key: "A" | "B",
    units: string,
    unitPrice: string,
    options: { limit?: string; requestId?: string; mode?: Call["mode"] } = {}
  ): Call {
    return {
      request: {
        requestId: options.requestId ?? this.nextRequestId(),
        user: this.manifest.user,
        epoch: this.epoch,
        provider: this.provider(key),
        limit: options.limit ?? "6000"
      },
      units,
      unitPrice,
      mode: options.mode
    };
  }

  async cleanup(): Promise<void> {
    try {
      await this.actors?.close();
    } finally {
      rmSync(this.dataDir, { recursive: true, force: true });
    }
  }
}

export async function createFixture(options: FixtureOptions = {}): Promise<ActorFixture> {
  mkdirSync(TEST_ROOT, { recursive: true });
  const dataDir = mkdtempSync(join(TEST_ROOT, "case-"));
  const fixture = new ActorFixture(options.epoch ?? "1", dataDir, options.manifest);
  fixture.actors = await fixture.open();
  return fixture;
}

export function assertUsage(
  usage: { requestId: string; units: string; unitPrice: string; fee: string; state: string },
  expected: { requestId?: string; units?: string; unitPrice?: string; fee?: string; state?: string }
): void {
  if (expected.requestId !== undefined) assert.equal(usage.requestId, expected.requestId);
  if (expected.units !== undefined) assert.equal(usage.units, expected.units);
  if (expected.unitPrice !== undefined) assert.equal(usage.unitPrice, expected.unitPrice);
  if (expected.fee !== undefined) assert.equal(usage.fee, expected.fee);
  if (expected.state !== undefined) assert.equal(usage.state, expected.state);
}

export { TEST_ROOT };
