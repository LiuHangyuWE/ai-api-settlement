import type { Manifest } from "../protocol/v1.ts";
import type { CaseId } from "./ids.ts";

const expected: Record<CaseId, Record<string, unknown>> = {
  BASIC: {
    deposit: "10000",
    reserveLimit: "6000",
    usage: { units: "45", unitPrice: "100", fee: "4500", state: "ACCEPTED" },
    registration: { status: "CONFIRMED", digestMatches: true },
    latestA: { nonce: "1", cumulativeAmount: "4500" },
    settle: { status: "success", amount: "4500" },
    providerAReceived: "4500",
    snapshotAfter: { phase: "ACTIVE", balance: "5500", settledA: "4500", settledB: "0" },
    accountAfter: {
      balance: "5500", settledA: "4500", settledB: "0",
      registeredA: "4500", registeredB: "0", reserved: "0", available: "5500", gate: "OPEN",
    },
  },
  S1: {
    deposit: "10000",
    reserve: { reservedCount: 1, noBudgetCount: 1 },
    availableAfterReserve: "4000",
    usage: { units: "45", unitPrice: "100", fee: "4500", state: "ACCEPTED" },
    availableAfterConfirm: "5500",
    accountAfterConfirm: {
      registeredTotal: "4500", reserved: "0", available: "5500",
    },
    settle: { status: "success", amount: "4500" },
    settledTotal: "4500",
    snapshotAfter: { phase: "ACTIVE", balance: "5500" },
  },
  S2: {
    deposit: "10000",
    calls: 1000,
    totalFee: "5000",
    historyCount: 1000,
    historyFeeSum: "5000",
    historyIntegrity: {
      uniqueRequestIds: true,
      expectedRequestIds: true,
      allAccepted: true,
      unitsMatch: true,
      unitPriceMatch: true,
      feeMatch: true,
    },
    noPendingTicket: true,
    latestA: { nonce: "1000", cumulativeAmount: "5000" },
    accountAfterConfirm: {
      registeredA: "5000", registeredB: "0", reserved: "0", available: "5000",
    },
    tamperedAmount: { rejected: true, settledA: "0" },
    tamperedProvider: { rejected: true, settledB: "0" },
    validSettle: { status: "success", amount: "5000" },
    replay: { rejected: true, settledA: "5000" },
    snapshotAfter: { phase: "ACTIVE", balance: "5000", settledA: "5000", settledB: "0" },
    providerAReceived: "5000",
  },
  S3: {
    deposit: "10000",
    firstTicket: { nonce: "1", cumulativeAmount: "4500" },
    pendingReceiptIsNull: true,
    pendingTransaction: true,
    snapshotWhilePending: {
      phase: "ACTIVE", balance: "10000", settledA: "0", settledB: "0",
    },
    accountWhilePending: {
      registeredA: "5000", registeredB: "0", reserved: "0", available: "5000",
    },
    availableWhilePending: "5000",
    firstSettle: { status: "success", amount: "4500" },
    snapshotAfterFirst: {
      phase: "ACTIVE", balance: "5500", settledA: "4500", settledB: "0",
    },
    accountAfterFirst: {
      balance: "5500", settledA: "4500", settledB: "0",
      registeredA: "5000", registeredB: "0", reserved: "0", available: "5000", gate: "OPEN",
    },
    availableAfterFirst: "5000",
    secondTicket: { nonce: "2", cumulativeAmount: "5000" },
    secondSettle: { status: "success", amount: "500" },
    snapshotAfterSecond: {
      phase: "ACTIVE", balance: "5000", settledA: "5000", settledB: "0",
    },
    availableAfterSecond: "5000",
    replayOld: { rejected: true },
    replayNew: { rejected: true },
    snapshotAfterReplay: {
      phase: "ACTIVE", balance: "5000", settledA: "5000", settledB: "0",
    },
    providerAReceived: "5000",
  },
  S4A: {
    deposit: "10000",
    prep: {
      latestA: { nonce: "1", cumulativeAmount: "5000" },
      latestB: { nonce: "1", cumulativeAmount: "1500" },
    },
    snapshotBeforeExit: {
      phase: "ACTIVE", balance: "5000", settledA: "5000", settledB: "0",
    },
    accountBeforeExit: {
      registeredA: "5000", registeredB: "1500", reserved: "0", available: "3500", gate: "OPEN",
    },
    close: {
      totalA: "5000", totalB: "1500", sigAValid: true, sigBValid: true, sameDigest: true,
    },
    accountAfterClosing: { gate: "CLOSING", available: null },
    exit: { status: "success" },
    snapshotAfter: {
      phase: "CLOSED", balance: "0", settledA: "5000", settledB: "1500",
    },
    balances: { providerA: "5000", providerB: "1500", user: "3500", vault: "0" },
    sum: "10000",
  },
  S4B: {
    deposit: "10000",
    prep: {
      latestA: { nonce: "1", cumulativeAmount: "5000" },
      latestB: { nonce: "1", cumulativeAmount: "1500" },
    },
    gatewayStopped: { reachable: false },
    chainReadableAfterStop: true,
    freeze: { status: "success" },
    deadline: { delta: "86400" },
    earlyWithdraw: { rejected: true },
    snapshotAfterEarly: {
      phase: "FROZEN", balance: "5000", settledA: "5000", settledB: "0",
    },
    settleB: { status: "success", amount: "1500" },
    settleBWithinWindow: true,
    snapshotAfterB: {
      phase: "FROZEN", balance: "3500", settledA: "5000", settledB: "1500",
    },
    withdraw: { status: "success", amount: "3500" },
    withdrawAfterDeadline: true,
    snapshotAfter: {
      phase: "CLOSED", balance: "0", settledA: "5000", settledB: "1500",
    },
    balances: { providerA: "5000", providerB: "1500", user: "3500", vault: "0" },
    sum: "10000",
    gatewayOffline: { reachable: false, available: null },
  },
};

export function expectedFor(caseId: CaseId): Record<string, unknown> {
  return structuredClone(expected[caseId]);
}

export function inputsFor(caseId: CaseId, manifest: Manifest): Record<string, unknown> {
  return {
    caseId,
    runId: manifest.runId,
    chainId: manifest.chainId,
    token: manifest.token,
    vault: manifest.vault,
    user: manifest.user,
    session: manifest.session,
    providerA: manifest.providerA,
    providerB: manifest.providerB,
    amounts: {
      deposit: "10000",
      basicLimit: "6000",
      basicFee: "4500",
      s2Calls: 1000,
      s2UnitPrice: "5",
      s3FirstFee: "4500",
      s3SecondFee: "500",
      s4A: "5000",
      s4B: "1500",
      refund: "3500",
    },
  };
}
