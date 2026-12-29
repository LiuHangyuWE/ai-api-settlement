import { createHash } from "node:crypto";
import type {
  Account, Close, Gateway, Manifest, Receipt, Reservation,
  SignedVoucher, Snapshot, Usage, Voucher, Actors,
} from "../../protocol/v1.ts";
import { voucherDigest } from "../../protocol/typed.ts";
import type {
  ChainOps, GatewayControl, LabDeps, ProviderKey, TxOutcome,
} from "../types.ts";

function address(n: number): string {
  return "0x" + n.toString(16).padStart(40, "0");
}

function fail(code: string, message: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function hashOf(value: unknown): string {
  return "0x" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function voucherSig(voucher: Voucher): string {
  return hashOf({
    user: voucher.user.toLowerCase(),
    provider: voucher.provider.toLowerCase(),
    epoch: voucher.epoch,
    nonce: voucher.nonce,
    cumulativeAmount: voucher.cumulativeAmount,
  });
}

function closeSig(side: "A" | "B", list: Close): string {
  return hashOf({ side, list });
}

type StoredReservation = {
  request: Reservation;
  status: Receipt["status"];
  fee: string | null;
  nonce: string | null;
  cumulativeAmount: string | null;
  digest: string | null;
  ticket: SignedVoucher | null;
  reason: string | null;
};

type ProviderState = {
  latest: SignedVoucher | null;
  nonce: bigint;
  cumulative: bigint;
  history: Usage[];
  lastNonce: bigint;
  registeredTotal: bigint;
};

type PendingOp =
  | { kind: "settle"; key: ProviderKey; ticket: SignedVoucher }
  | { kind: "other"; apply: () => void };

export class FakeWorld {
  readonly manifest: Manifest;
  readonly snapshot: Snapshot;
  readonly tokenBalances = new Map<string, bigint>();
  readonly receipts = new Map<string, TxOutcome>();
  readonly pending = new Map<string, PendingOp>();
  readonly reservations = new Map<string, StoredReservation>();
  readonly providers: Record<ProviderKey, ProviderState>;
  readonly gateway: Gateway;
  readonly actors: Actors;
  readonly chain: ChainOps;
  readonly gatewayControl: GatewayControl;
  automine = true;
  gatewayReachable = true;
  gatewayClosing = false;
  gatewayPaused = false;
  registeredA = 0n;
  registeredB = 0n;
  reserved = 0n;
  currentBlock = 1;
  currentTimestamp = 1000;
  private txCounter = 0;

  constructor() {
    this.manifest = {
      runId: "fixture-e",
      chainId: "31337",
      token: address(1),
      vault: address(2),
      user: address(3),
      session: address(4),
      providerA: address(5),
      providerB: address(6),
      startBlock: "1",
    };
    this.snapshot = {
      user: this.manifest.user,
      blockNumber: "1",
      epoch: "1",
      session: this.manifest.session,
      phase: "ACTIVE",
      deadline: "0",
      balance: "10000",
      settledA: "0",
      settledB: "0",
    };
    for (const wallet of [this.manifest.token, this.manifest.vault, this.manifest.user,
      this.manifest.session, this.manifest.providerA, this.manifest.providerB]) {
      this.tokenBalances.set(wallet.toLowerCase(), 0n);
    }
    this.tokenBalances.set(this.manifest.vault.toLowerCase(), 10000n);
    this.providers = {
      A: { latest: null, nonce: 0n, cumulative: 0n, history: [], lastNonce: 0n, registeredTotal: 0n },
      B: { latest: null, nonce: 0n, cumulative: 0n, history: [], lastNonce: 0n, registeredTotal: 0n },
    };
    this.gateway = {
      reserve: async input => this.reserve(input),
      confirm: async (id, input) => this.confirm(id, input),
      lookup: async id => this.lookup(id),
      refuse: async (id, input) => this.refuse(id, input),
      account: async user => this.account(user),
      prepareClose: async (user, epoch) => this.prepareClose(user, epoch),
    };
    this.actors = {
      invoke: async input => this.invoke(input),
      recover: async requestId => this.recover(requestId),
      latest: async provider => this.latest(provider),
      history: async provider => this.history(provider),
      signClose: async list => this.signClose(list),
    };
    this.chain = {
      snapshot: async user => this.chainSnapshot(user),
      tokenBalance: async wallet => this.tokenBalance(wallet),
      vaultTokenBalance: async () => this.tokenBalance(this.manifest.vault),
      settle: async (key, ticket) => this.settle(key, ticket),
      broadcastSettle: async (key, ticket) => this.broadcastSettle(key, ticket),
      receipt: async hash => this.receipts.get(hash) ?? null,
      transactionPending: async hash => this.pending.has(hash),
      waitReceipt: async hash => this.waitReceipt(hash),
      freeze: async () => this.freeze(),
      withdraw: async () => this.withdraw(),
      cooperativeExit: async (list, sigA, sigB, unpaid) => this.cooperativeExit(list, sigA, sigB, unpaid),
      setAutomine: async enabled => {
        this.automine = enabled;
      },
      mine: async () => {
        this.mineBlock(this.currentTimestamp + 1);
      },
      latestTimestamp: async () => String(this.currentTimestamp),
      advanceTo: async timestamp => {
        const target = BigInt(timestamp);
        if (target <= BigInt(this.currentTimestamp)) {
          throw new Error("目标时间必须晚于当前区块时间");
        }
        if (this.pending.size > 0) throw new Error("推进时间前还有待打包操作");
        this.mineBlock(Number(target));
      },
      verifyClose: async (list, sigA, sigB) => this.verifyCloseSigs(list, sigA, sigB),
    };
    this.gatewayControl = {
      stop: () => {
        this.gatewayReachable = false;
        return Promise.resolve();
      },
      reachable: () => Promise.resolve(this.gatewayReachable),
    };
  }

  deps(evidence: (name: string, data: unknown) => Promise<void>): LabDeps {
    return {
      runId: this.manifest.runId,
      revision: "fixture",
      mode: "fixture",
      manifest: this.manifest,
      gateway: this.gateway,
      actors: this.actors,
      chain: this.chain,
      gatewayControl: this.gatewayControl,
      evidence,
      steps: [],
      syncTimeoutMs: 1000,
    };
  }

  private syncGateway() {
    if (!this.gatewayReachable) throw fail("CHAIN_UNAVAILABLE", "gateway is offline");
  }

  private available(): bigint {
    const snapshot = this.snapshot;
    const pendingA = this.registeredA - BigInt(snapshot.settledA);
    const pendingB = this.registeredB - BigInt(snapshot.settledB);
    return BigInt(snapshot.balance) - pendingA - pendingB - this.reserved;
  }

  private gate(): Account["gate"] {
    if (this.snapshot.phase === "CLOSED") return "CLOSED";
    if (this.snapshot.phase === "FROZEN") return "FROZEN";
    if (this.gatewayClosing) return "CLOSING";
    if (this.gatewayPaused || this.available() < 0n) return "PAUSED";
    if (this.snapshot.phase === "ACTIVE") return "OPEN";
    return "UNAVAILABLE";
  }

  private account(user: string): Account {
    this.syncGateway();
    if (user.toLowerCase() !== this.manifest.user.toLowerCase()) throw fail("NOT_FOUND", "unknown user");
    const gate = this.gate();
    return {
      ...this.snapshot,
      runId: this.manifest.runId,
      registeredA: this.registeredA.toString(),
      registeredB: this.registeredB.toString(),
      reserved: this.reserved.toString(),
      available: gate === "OPEN" ? this.available().toString() : null,
      gate,
    };
  }

  private reserve(input: Reservation): Receipt {
    this.syncGateway();
    if (input.user.toLowerCase() !== this.manifest.user.toLowerCase()) throw fail("INVALID", "wrong user");
    if (input.epoch !== this.snapshot.epoch) throw fail("INVALID", "wrong epoch");
    const existing = this.reservations.get(input.requestId);
    if (existing) {
      if (existing.request.user !== input.user || existing.request.epoch !== input.epoch
        || existing.request.provider !== input.provider || existing.request.limit !== input.limit) {
        throw fail("CONFLICT", "request id reused with different parameters");
      }
      return this.receiptOf(existing);
    }
    if (this.snapshot.phase !== "ACTIVE" || this.gatewayClosing || this.gatewayPaused) {
      throw fail("NOT_OPEN", "account is not open for new reservations");
    }
    if (BigInt(input.limit) <= 0n) throw fail("INVALID", "limit must be positive");
    if (BigInt(input.limit) > this.available()) throw fail("NO_BUDGET", "no budget");
    for (const stored of this.reservations.values()) {
      if (stored.request.user === input.user && stored.request.provider === input.provider
        && (stored.status === "RESERVED" || stored.status === "AWAITING_SIGNATURE")) {
        throw fail("BUSY", "provider already has an in-flight reservation");
      }
    }
    const stored: StoredReservation = {
      request: input,
      status: "RESERVED",
      fee: null,
      nonce: null,
      cumulativeAmount: null,
      digest: null,
      ticket: null,
      reason: null,
    };
    this.reservations.set(input.requestId, stored);
    this.reserved += BigInt(input.limit);
    return this.receiptOf(stored);
  }

  private receiptOf(stored: StoredReservation): Receipt {
    if (stored.status === "CONFIRMED") {
      return { requestId: stored.request.requestId, status: "CONFIRMED", digest: stored.digest! };
    }
    return {
      requestId: stored.request.requestId,
      status: stored.status as "RESERVED" | "AWAITING_SIGNATURE" | "EXPIRED",
      digest: null,
    };
  }

  private confirm(id: string, input: { fee: string; ticket: SignedVoucher }): Receipt {
    this.syncGateway();
    const stored = this.reservations.get(id);
    if (!stored) throw fail("NOT_FOUND", "reservation not found");
    if (stored.status === "CONFIRMED") {
      if (stored.fee === input.fee && stored.digest === voucherDigest(this.manifest, input.ticket.voucher)) {
        return this.receiptOf(stored);
      }
      throw fail("CONFLICT", "reservation already confirmed differently");
    }
    if (stored.status !== "RESERVED" && stored.status !== "AWAITING_SIGNATURE") {
      throw fail("CONFLICT", "reservation is not confirmable");
    }
    const fee = BigInt(input.fee);
    if (fee <= 0n || fee > BigInt(stored.request.limit)) throw fail("INVALID", "invalid fee");
    const voucher = input.ticket.voucher;
    if (voucher.user.toLowerCase() !== stored.request.user.toLowerCase()
      || voucher.epoch !== stored.request.epoch
      || voucher.provider.toLowerCase() !== stored.request.provider.toLowerCase()) {
      throw fail("BAD_TICKET", "ticket does not match reservation");
    }
    if (input.ticket.signature !== voucherSig(voucher)) throw fail("BAD_TICKET", "bad signature");
    const side: ProviderKey = voucher.provider.toLowerCase() === this.manifest.providerA.toLowerCase() ? "A" : "B";
    const state = this.providers[side];
    if (BigInt(voucher.nonce) !== state.lastNonce + 1n) throw fail("BAD_TICKET", "nonce is not consecutive");
    if (BigInt(voucher.cumulativeAmount) - state.registeredTotal !== fee) {
      throw fail("BAD_TICKET", "cumulative delta does not equal fee");
    }
    this.reserved -= BigInt(stored.request.limit);
    state.lastNonce = BigInt(voucher.nonce);
    state.registeredTotal = BigInt(voucher.cumulativeAmount);
    if (side === "A") this.registeredA = state.registeredTotal;
    else this.registeredB = state.registeredTotal;
    stored.status = "CONFIRMED";
    stored.fee = input.fee;
    stored.nonce = voucher.nonce;
    stored.cumulativeAmount = voucher.cumulativeAmount;
    stored.digest = voucherDigest(this.manifest, voucher);
    stored.ticket = structuredClone(input.ticket);
    return this.receiptOf(stored);
  }

  private lookup(id: string): Receipt {
    this.syncGateway();
    const stored = this.reservations.get(id);
    if (!stored) throw fail("NOT_FOUND", "reservation not found");
    return this.receiptOf(stored);
  }

  private refuse(id: string, input: { reason: "DECLINED" | "TIMEOUT" }): Receipt {
    this.syncGateway();
    const stored = this.reservations.get(id);
    if (!stored) throw fail("NOT_FOUND", "reservation not found");
    if (stored.status === "CONFIRMED") throw fail("CONFLICT", "already confirmed");
    stored.status = "AWAITING_SIGNATURE";
    stored.reason = input.reason;
    this.gatewayPaused = true;
    return this.receiptOf(stored);
  }

  private prepareClose(user: string, epoch: string) {
    this.syncGateway();
    if (user.toLowerCase() !== this.manifest.user.toLowerCase() || epoch !== this.snapshot.epoch) {
      throw fail("INVALID", "wrong user or epoch");
    }
    this.gatewayClosing = true;
    const pendingIds = [...this.reservations.values()]
      .filter(item => item.status === "RESERVED" || item.status === "AWAITING_SIGNATURE")
      .map(item => item.request.requestId);
    if (pendingIds.length > 0) return { status: "WAITING" as const, pendingIds };
    return {
      status: "READY" as const,
      list: {
        user: this.manifest.user,
        epoch,
        providerA: this.manifest.providerA,
        totalA: this.registeredA.toString(),
        providerB: this.manifest.providerB,
        totalB: this.registeredB.toString(),
      },
    };
  }

  private invoke(input: {
    request: Reservation;
    units: string;
    unitPrice: string;
    mode?: "SIGN" | "DECLINE" | "DROP_REPLY";
  }): Usage {
    const request = input.request;
    const side: ProviderKey = request.provider.toLowerCase() === this.manifest.providerA.toLowerCase() ? "A" : "B";
    const state = this.providers[side];
    const fee = BigInt(input.units) * BigInt(input.unitPrice);
    if (fee > BigInt(request.limit)) throw new Error("fee exceeds reservation limit");
    const reservation = this.reserve(request);
    if (input.mode === "DECLINE") {
      this.refuse(request.requestId, { reason: "DECLINED" });
      const usage: Usage = {
        requestId: request.requestId, units: input.units, unitPrice: input.unitPrice,
        fee: fee.toString(), state: "UNSIGNED",
      };
      state.history.push(usage);
      return usage;
    }
    const nonce = state.nonce + 1n;
    const cumulative = state.cumulative + fee;
    const voucher: Voucher = {
      user: request.user,
      provider: request.provider,
      epoch: request.epoch,
      nonce: nonce.toString(),
      cumulativeAmount: cumulative.toString(),
    };
    const ticket: SignedVoucher = { voucher, signature: voucherSig(voucher) };
    if (reservation.status !== "RESERVED" && reservation.status !== "AWAITING_SIGNATURE") {
      if (reservation.status !== "CONFIRMED") throw new Error("reservation is not usable");
    }
    this.confirm(request.requestId, { fee: fee.toString(), ticket });
    state.nonce = nonce;
    state.cumulative = cumulative;
    state.latest = structuredClone(ticket);
    const usage: Usage = {
      requestId: request.requestId, units: input.units, unitPrice: input.unitPrice,
      fee: fee.toString(), state: "ACCEPTED",
    };
    state.history.push(usage);
    return usage;
  }

  private recover(requestId: string): Usage {
    for (const state of Object.values(this.providers)) {
      const found = state.history.find(item => item.requestId === requestId);
      if (found) return found;
    }
    throw new Error("unknown request: " + requestId);
  }

  private latest(provider: string): SignedVoucher | null {
    const state = provider.toLowerCase() === this.manifest.providerA.toLowerCase()
      ? this.providers.A
      : provider.toLowerCase() === this.manifest.providerB.toLowerCase()
        ? this.providers.B
        : null;
    if (!state) throw new Error("unknown provider");
    return state.latest ? structuredClone(state.latest) : null;
  }

  private history(provider: string): Usage[] {
    const state = provider.toLowerCase() === this.manifest.providerA.toLowerCase()
      ? this.providers.A
      : provider.toLowerCase() === this.manifest.providerB.toLowerCase()
        ? this.providers.B
        : null;
    if (!state) throw new Error("unknown provider");
    return structuredClone(state.history);
  }

  private signClose(list: Close) {
    const totalA = this.providers.A.latest?.voucher.cumulativeAmount ?? "0";
    const totalB = this.providers.B.latest?.voucher.cumulativeAmount ?? "0";
    if (list.user.toLowerCase() !== this.manifest.user.toLowerCase()
      || list.epoch !== this.snapshot.epoch
      || list.providerA.toLowerCase() !== this.manifest.providerA.toLowerCase()
      || list.providerB.toLowerCase() !== this.manifest.providerB.toLowerCase()
      || list.totalA !== totalA || list.totalB !== totalB) {
      throw new Error("close list does not match the latest accepted tickets");
    }
    return { sigA: closeSig("A", list), sigB: closeSig("B", list) };
  }

  private chainSnapshot(user: string): Snapshot {
    if (user.toLowerCase() !== this.manifest.user.toLowerCase()) throw new Error("unknown user");
    return structuredClone(this.snapshot);
  }

  private tokenBalance(wallet: string): string {
    return (this.tokenBalances.get(wallet.toLowerCase()) ?? 0n).toString();
  }

  private providerKey(key: ProviderKey): string {
    return key === "A" ? this.manifest.providerA : this.manifest.providerB;
  }

  private validateSettle(key: ProviderKey, ticket: SignedVoucher): bigint {
    const voucher = ticket.voucher;
    if (ticket.signature !== voucherSig(voucher)) throw new Error("invalid voucher signature");
    if (voucher.provider.toLowerCase() !== this.providerKey(key).toLowerCase()) {
      throw new Error("caller is not the voucher provider");
    }
    if (voucher.user.toLowerCase() !== this.manifest.user.toLowerCase()
      || voucher.epoch !== this.snapshot.epoch) {
      throw new Error("voucher does not belong to this user and epoch");
    }
    if (this.snapshot.phase !== "ACTIVE" && this.snapshot.phase !== "FROZEN") {
      throw new Error("account is not payable");
    }
    if (this.snapshot.phase === "FROZEN"
      && BigInt(this.currentTimestamp) + 1n >= BigInt(this.snapshot.deadline)) {
      throw new Error("challenge window has ended");
    }
    const settled = key === "A" ? BigInt(this.snapshot.settledA) : BigInt(this.snapshot.settledB);
    const delta = BigInt(voucher.cumulativeAmount) - settled;
    if (delta <= 0n) throw new Error("voucher has no positive delta");
    if (delta > BigInt(this.snapshot.balance)) throw new Error("vault balance is insufficient");
    return delta;
  }

  private broadcastSettle(key: ProviderKey, ticket: SignedVoucher): { hash: string } {
    this.validateSettle(key, ticket);
    const hash = this.nextHash();
    if (this.automine) {
      this.currentBlock += 1;
      this.currentTimestamp += 1;
      this.applySettle(key, ticket, hash);
    } else {
      this.pending.set(hash, { kind: "settle", key, ticket });
    }
    return { hash };
  }

  private applySettle(key: ProviderKey, ticket: SignedVoucher, hash: string) {
    const delta = this.validateSettle(key, ticket);
    const provider = this.providerKey(key);
    this.snapshot.balance = (BigInt(this.snapshot.balance) - delta).toString();
    if (key === "A") this.snapshot.settledA = ticket.voucher.cumulativeAmount;
    else this.snapshot.settledB = ticket.voucher.cumulativeAmount;
    this.tokenBalances.set(this.manifest.vault.toLowerCase(), BigInt(this.snapshot.balance));
    this.tokenBalances.set(provider.toLowerCase(), (this.tokenBalances.get(provider.toLowerCase()) ?? 0n) + delta);
    this.snapshot.blockNumber = String(this.currentBlock);
    this.receipts.set(hash, this.makeReceipt(hash));
  }

  private settle(key: ProviderKey, ticket: SignedVoucher): Promise<TxOutcome> {
    const { hash } = this.broadcastSettle(key, ticket);
    if (!this.automine) return Promise.reject(new Error("自动出块关闭，不能直接等待回执"));
    return Promise.resolve(this.waitReceipt(hash));
  }

  private waitReceipt(hash: string): TxOutcome {
    if (this.pending.has(hash)) throw new Error("交易仍在等待打包");
    const receipt = this.receipts.get(hash);
    if (!receipt) throw new Error("找不到交易回执");
    return structuredClone(receipt);
  }

  private freeze(): Promise<TxOutcome> {
    if (!this.automine) return Promise.reject(new Error("fixture 只支持自动出块"));
    if (this.snapshot.phase !== "ACTIVE") return Promise.reject(new Error("account is not active"));
    const hash = this.nextHash();
    this.currentBlock += 1;
    this.currentTimestamp += 1;
    this.snapshot.phase = "FROZEN";
    this.snapshot.deadline = String(this.currentTimestamp + 86400);
    this.snapshot.blockNumber = String(this.currentBlock);
    const receipt = this.makeReceipt(hash);
    this.receipts.set(hash, receipt);
    return Promise.resolve(receipt);
  }

  private withdraw(): Promise<TxOutcome> {
    if (!this.automine) return Promise.reject(new Error("fixture 只支持自动出块"));
    if (this.snapshot.phase !== "FROZEN") return Promise.reject(new Error("account is not frozen"));
    if (BigInt(this.currentTimestamp) + 1n < BigInt(this.snapshot.deadline)) {
      return Promise.reject(new Error("challenge window has not ended"));
    }
    const hash = this.nextHash();
    this.currentBlock += 1;
    this.currentTimestamp += 1;
    const refund = BigInt(this.snapshot.balance);
    this.tokenBalances.set(this.manifest.vault.toLowerCase(), 0n);
    this.tokenBalances.set(
      this.manifest.user.toLowerCase(),
      (this.tokenBalances.get(this.manifest.user.toLowerCase()) ?? 0n) + refund,
    );
    this.snapshot.balance = "0";
    this.snapshot.phase = "CLOSED";
    this.snapshot.blockNumber = String(this.currentBlock);
    const receipt = this.makeReceipt(hash);
    this.receipts.set(hash, receipt);
    return Promise.resolve(receipt);
  }

  private verifyCloseSigs(list: Close, sigA: string, sigB: string) {
    const sigAValid = sigA === closeSig("A", list);
    const sigBValid = sigB === closeSig("B", list);
    return { sigAValid, sigBValid, sameDigest: sigAValid && sigBValid };
  }

  private cooperativeExit(
    list: Close, sigA: string, sigB: string, unpaid: SignedVoucher[],
  ): Promise<TxOutcome> {
    if (!this.automine) return Promise.reject(new Error("fixture 只支持自动出块"));
    if (this.snapshot.phase !== "ACTIVE") return Promise.reject(new Error("account is not active"));
    const verified = this.verifyCloseSigs(list, sigA, sigB);
    if (!verified.sigAValid || !verified.sigBValid) {
      return Promise.reject(new Error("invalid close signature"));
    }
    if (list.user.toLowerCase() !== this.manifest.user.toLowerCase()
      || list.epoch !== this.snapshot.epoch
      || list.providerA.toLowerCase() !== this.manifest.providerA.toLowerCase()
      || list.providerB.toLowerCase() !== this.manifest.providerB.toLowerCase()) {
      return Promise.reject(new Error("close list identity mismatch"));
    }
    const deltaA = BigInt(list.totalA) - BigInt(this.snapshot.settledA);
    const deltaB = BigInt(list.totalB) - BigInt(this.snapshot.settledB);
    if (deltaA < 0n || deltaB < 0n) return Promise.reject(new Error("close total below settled level"));
    for (const [provider, total] of [[this.manifest.providerA, list.totalA], [this.manifest.providerB, list.totalB]] as const) {
      const delta = provider === this.manifest.providerA ? deltaA : deltaB;
      if (delta <= 0n) continue;
      const ticket = unpaid.find(item => item.voucher.provider.toLowerCase() === provider.toLowerCase()
        && item.voucher.cumulativeAmount === total && item.signature === voucherSig(item.voucher));
      if (!ticket) return Promise.reject(new Error("missing or invalid ticket for positive delta"));
    }
    const refund = BigInt(this.snapshot.balance) - deltaA - deltaB;
    if (refund < 0n) return Promise.reject(new Error("insufficient balance for exit"));
    const hash = this.nextHash();
    this.currentBlock += 1;
    this.currentTimestamp += 1;
    this.tokenBalances.set(this.manifest.vault.toLowerCase(), 0n);
    this.tokenBalances.set(
      this.manifest.providerA.toLowerCase(),
      (this.tokenBalances.get(this.manifest.providerA.toLowerCase()) ?? 0n) + deltaA,
    );
    this.tokenBalances.set(
      this.manifest.providerB.toLowerCase(),
      (this.tokenBalances.get(this.manifest.providerB.toLowerCase()) ?? 0n) + deltaB,
    );
    this.tokenBalances.set(
      this.manifest.user.toLowerCase(),
      (this.tokenBalances.get(this.manifest.user.toLowerCase()) ?? 0n) + refund,
    );
    this.snapshot.settledA = list.totalA;
    this.snapshot.settledB = list.totalB;
    this.snapshot.balance = "0";
    this.snapshot.phase = "CLOSED";
    this.snapshot.blockNumber = String(this.currentBlock);
    const receipt = this.makeReceipt(hash);
    this.receipts.set(hash, receipt);
    return Promise.resolve(receipt);
  }

  private mineBlock(timestamp: number) {
    this.currentBlock += 1;
    this.currentTimestamp = timestamp;
    const queued = [...this.pending.entries()];
    this.pending.clear();
    for (const [hash, operation] of queued) {
      if (operation.kind === "settle") {
        this.applySettle(operation.key, operation.ticket, hash);
      } else {
        operation.apply();
      }
    }
    this.snapshot.blockNumber = String(this.currentBlock);
  }

  private nextHash(): string {
    this.txCounter += 1;
    return "0x" + this.txCounter.toString(16).padStart(64, "0");
  }

  private makeReceipt(hash: string): TxOutcome {
    return {
      hash,
      blockNumber: String(this.currentBlock),
      blockTimestamp: String(this.currentTimestamp),
      status: "success",
      gasUsed: "21000",
    };
  }
}

export function fixtureDeps(world = new FakeWorld()) {
  const evidenceFiles: { name: string; data: unknown }[] = [];
  const deps = world.deps(async (name, data) => {
    evidenceFiles.push({ name, data });
  });
  return { world, deps, evidenceFiles };
}

