import type {
  Account, Actors, Close, Gateway, Manifest, SignedVoucher, Snapshot,
} from "../protocol/v1.ts";

export type ProviderKey = "A" | "B";

export type TxOutcome = {
  hash: string;
  blockNumber: string;
  blockTimestamp: string;
  status: "success" | "reverted";
  gasUsed: string;
};

// E 只需要这些链上能力；真实实现用 ethers，测试注入进程内替身。
export type ChainOps = {
  snapshot(user: string): Promise<Snapshot>;
  tokenBalance(address: string): Promise<string>;
  vaultTokenBalance(): Promise<string>;
  settle(provider: ProviderKey, ticket: SignedVoucher): Promise<TxOutcome>;
  broadcastSettle(provider: ProviderKey, ticket: SignedVoucher): Promise<{ hash: string }>;
  receipt(hash: string): Promise<TxOutcome | null>;
  transactionPending(hash: string): Promise<boolean>;
  waitReceipt(hash: string, timeoutMs?: number): Promise<TxOutcome>;
  freeze(): Promise<TxOutcome>;
  withdraw(): Promise<TxOutcome>;
  cooperativeExit(
    list: Close, sigA: string, sigB: string, unpaid: SignedVoucher[],
  ): Promise<TxOutcome>;
  setAutomine(enabled: boolean): Promise<void>;
  mine(): Promise<void>;
  latestTimestamp(): Promise<string>;
  advanceTo(timestamp: string): Promise<void>;
  verifyClose(
    list: Close, sigA: string, sigB: string,
  ): Promise<{ sigAValid: boolean; sigBValid: boolean; sameDigest: boolean }>;
};

export type GatewayControl = {
  stop(): Promise<void>;
  reachable(): Promise<boolean>;
};

export type EvidenceSink = (name: string, data: unknown) => Promise<void>;

export type Step = {
  action: string;
  actor: "E" | "A" | "B" | "C" | "D" | "user" | "providerA" | "providerB" | "chain";
  detail?: unknown;
};

export type LabDeps = {
  runId: string;
  revision: string;
  mode: "integrated" | "fixture";
  manifest: Manifest;
  gateway: Gateway;
  actors: Actors;
  chain: ChainOps;
  gatewayControl: GatewayControl;
  evidence: EvidenceSink;
  steps: Step[];
  syncTimeoutMs?: number;
};

export type ScenarioObservation = {
  actual: Record<string, unknown>;
  evidence: string[];
};

export type Scenario = (deps: LabDeps) => Promise<ScenarioObservation>;

export type LabResult = {
  caseId: string;
  runId: string;
  revision: string;
  mode: "integrated" | "fixture";
  inputs: Record<string, unknown>;
  steps: Step[];
  expected: Record<string, unknown>;
  actual: Record<string, unknown> | null;
  passed: boolean | null;
  evidence: string[];
  error: string | null;
};

export type { Account };
