import { TypedDataEncoder } from "ethers";
import { closeTypes, domain, voucherDigest } from "../protocol/typed.ts";
import type {
  Account, Close, Reservation, SignedVoucher, Snapshot, Usage,
} from "../protocol/v1.ts";
import { requestId } from "./ids.ts";
import type {
  LabDeps, ProviderKey, Scenario, ScenarioObservation,
} from "./types.ts";
import { messageOf, poll } from "./verify.ts";

const EPOCH = "1";

function provider(deps: LabDeps, key: ProviderKey): string {
  return key === "A" ? deps.manifest.providerA : deps.manifest.providerB;
}

function summary(snapshot: Snapshot) {
  return {
    phase: snapshot.phase,
    balance: snapshot.balance,
    settledA: snapshot.settledA,
    settledB: snapshot.settledB,
  };
}

function ticketSummary(ticket: SignedVoucher) {
  return {
    nonce: ticket.voucher.nonce,
    cumulativeAmount: ticket.voucher.cumulativeAmount,
  };
}

function add(a: string, b: string): string {
  return (BigInt(a) + BigInt(b)).toString();
}

function accountTotal(account: Account): string {
  return add(account.registeredA, account.registeredB);
}

function amountOf(before: string, after: string): string {
  return (BigInt(after) - BigInt(before)).toString();
}

function errorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    return String((error as { code: unknown }).code);
  }
  return null;
}

function record(deps: LabDeps, action: string, actor: LabDeps["steps"][number]["actor"], detail?: unknown) {
  deps.steps.push(detail === undefined ? { action, actor } : { action, actor, detail });
}

function reservation(deps: LabDeps, tag: string, key: ProviderKey, limit: string): Reservation {
  return {
    requestId: requestId(deps.runId, tag),
    user: deps.manifest.user,
    epoch: EPOCH,
    provider: provider(deps, key),
    limit,
  };
}

async function invoke(
  deps: LabDeps,
  tag: string,
  key: ProviderKey,
  units: string,
  unitPrice: string,
  limit: string,
): Promise<{ request: Reservation; usage: Usage; ticket: SignedVoucher }> {
  const request = reservation(deps, tag, key, limit);
  record(deps, "调用 D 并按用量签票", key === "A" ? "providerA" : "providerB", {
    requestId: request.requestId, units, unitPrice, limit,
  });
  const usage = await deps.actors.invoke({ request, units, unitPrice });
  const ticket = await deps.actors.latest(request.provider);
  if (!ticket) throw new Error("D 已返回用量，但商家 " + key + " 没有可读的最新票");
  return { request, usage, ticket };
}

async function prepareS4(deps: LabDeps, save: (name: string, data: unknown) => Promise<void>) {
  const first = await invoke(deps, "s4-a", "A", "50", "100", "6000");
  const settleA = await deps.chain.settle("A", first.ticket);
  record(deps, "主钱包先让 A 结清 50", "providerA", settleA.hash);

  const second = await invoke(deps, "s4-b", "B", "15", "100", "2000");
  const account = await poll(
    () => deps.gateway.account(deps.manifest.user),
    value => value.registeredA === "5000" && value.registeredB === "1500"
      && value.settledA === "5000" && value.available === "3500",
    deps.syncTimeoutMs ?? 30000,
  );
  const snapshot = await deps.chain.snapshot(deps.manifest.user);
  await save("s4-prep.json", {
    a: { usage: first.usage, ticket: first.ticket, settle: settleA },
    b: { usage: second.usage, ticket: second.ticket },
    snapshot,
    account,
  });
  return {
    aTicket: first.ticket,
    bTicket: second.ticket,
    account,
    snapshot,
    settleA,
  };
}

export const basic: Scenario = async deps => {
  const files: string[] = [];
  const save = async (name: string, data: unknown) => {
    await deps.evidence(name, data);
    files.push(name);
  };
  const user = deps.manifest.user;

  const first = await invoke(deps, "basic-a", "A", "45", "100", "6000");
  const digest = voucherDigest(deps.manifest, first.ticket.voucher);
  const registration = await deps.gateway.lookup(first.request.requestId);
  await save("basic-usage.json", {
    usage: first.usage,
    ticket: first.ticket,
    digest,
    registration,
  });

  const before = await deps.chain.snapshot(user);
  await save("basic-snapshot-before.json", before);
  const settle = await deps.chain.settle("A", first.ticket);
  const after = await deps.chain.snapshot(user);
  const syncTimeoutMs = deps.syncTimeoutMs ?? 30000;
  const account = await poll(
    () => deps.gateway.account(user),
    value => value.balance === after.balance
      && value.settledA === after.settledA
      && value.settledB === after.settledB
      && BigInt(value.blockNumber) >= BigInt(after.blockNumber),
    syncTimeoutMs,
  );
  const providerBalance = await deps.chain.tokenBalance(deps.manifest.providerA);
  await save("basic-receipts.json", { settle });
  await save("basic-snapshot-after.json", after);
  await save("basic-account.json", account);

  const actual = {
    deposit: "10000",
    reserveLimit: "6000",
    usage: first.usage,
    registration: { status: registration.status, digestMatches: registration.digest === digest },
    latestA: ticketSummary(first.ticket),
    settle: { status: settle.status, amount: amountOf(before.settledA, after.settledA) },
    providerAReceived: providerBalance,
    snapshotAfter: summary(after),
    accountAfter: account,
  };
  return { actual, evidence: files };
};

export const s1: Scenario = async deps => {
  const files: string[] = [];
  const save = async (name: string, data: unknown) => {
    await deps.evidence(name, data);
    files.push(name);
  };
  const user = deps.manifest.user;
  const requests = [
    reservation(deps, "s1-a", "A", "6000"),
    reservation(deps, "s1-b", "B", "6000"),
  ];
  record(deps, "并发发出两个 6000 的预留", "E", requests.map(item => item.requestId));
  const settled = await Promise.allSettled(requests.map(item => deps.gateway.reserve(item)));
  const outcomes = settled.map((item, index) => item.status === "fulfilled"
    ? {
      requestId: requests[index].requestId,
      provider: index === 0 ? "A" : "B",
      status: item.value.status,
    }
    : {
      requestId: requests[index].requestId,
      provider: index === 0 ? "A" : "B",
      status: "REJECTED",
      code: errorCode(item.reason),
      message: messageOf(item.reason),
    });
  await save("s1-reservations.json", { requests, outcomes });

  const winnerIndex = settled.findIndex(item => item.status === "fulfilled" && item.value.status === "RESERVED");
  if (winnerIndex < 0) throw new Error("两个并发预留没有产生唯一成功者");
  const winnerRequest = requests[winnerIndex];
  const loserIndex = winnerIndex === 0 ? 1 : 0;
  const winnerKey: ProviderKey = winnerIndex === 0 ? "A" : "B";

  const afterReserve = await deps.gateway.account(user);
  await save("s1-account-after-reserve.json", afterReserve);
  record(deps, "获准方继续花费 45 并签票", winnerIndex === 0 ? "providerA" : "providerB", winnerRequest.requestId);
  const usage = await deps.actors.invoke({ request: winnerRequest, units: "45", unitPrice: "100" });
  const afterConfirm = await deps.gateway.account(user);
  await save("s1-account-after-confirm.json", afterConfirm);

  const ticket = await deps.actors.latest(winnerRequest.provider);
  if (!ticket) throw new Error("S1 获准方没有最新票");
  const before = await deps.chain.snapshot(user);
  const settle = await deps.chain.settle(winnerKey, ticket);
  const after = await deps.chain.snapshot(user);
  await save("s1-receipt.json", { settle });
  await save("s1-snapshot-after.json", after);

  const actual = {
    deposit: "10000",
    reserve: {
      reservedCount: outcomes.filter(item => item.status === "RESERVED").length,
      noBudgetCount: outcomes.filter(item => item.status === "REJECTED" && item.code === "NO_BUDGET").length,
    },
    availableAfterReserve: afterReserve.available,
    usage,
    availableAfterConfirm: afterConfirm.available,
    accountAfterConfirm: {
      registeredTotal: accountTotal(afterConfirm),
      reserved: afterConfirm.reserved,
      available: afterConfirm.available,
    },
    settle: {
      status: settle.status,
      amount: amountOf(
        (BigInt(before.settledA) + BigInt(before.settledB)).toString(),
        (BigInt(after.settledA) + BigInt(after.settledB)).toString(),
      ),
    },
    settledTotal: add(after.settledA, after.settledB),
    snapshotAfter: summary(after),
    winner: { provider: winnerKey, loser: loserIndex === 0 ? "A" : "B", outcomes },
  };
  return { actual, evidence: files };
};

export const s2: Scenario = async deps => {
  const files: string[] = [];
  const save = async (name: string, data: unknown) => {
    await deps.evidence(name, data);
    files.push(name);
  };
  const user = deps.manifest.user;
  const started = Date.now();
  const usages: Usage[] = [];
  for (let i = 0; i < 1000; i += 1) {
    const request = reservation(deps, "s2-" + String(i).padStart(4, "0"), "A", "100");
    usages.push(await deps.actors.invoke({ request, units: "1", unitPrice: "5" }));
  }
  record(deps, "向同一家顺序调用 1000 次", "E", { calls: usages.length, elapsedMs: Date.now() - started });
  const history = await deps.actors.history(deps.manifest.providerA);
  const latest = await deps.actors.latest(deps.manifest.providerA);
  if (!latest) throw new Error("S2 结束后没有最新票");
  const account = await deps.gateway.account(user);
  const totalFee = usages.reduce((sum, item) => sum + BigInt(item.fee), 0n).toString();
  const historyFee = history.reduce((sum, item) => sum + BigInt(item.fee), 0n).toString();
  const digest = voucherDigest(deps.manifest, latest.voucher);
  const expectedIds = new Set(
    Array.from({ length: 1000 }, (_item, index) =>
      requestId(deps.runId, "s2-" + String(index).padStart(4, "0"))),
  );
  const historyIds = history.map(item => item.requestId);
  const historyIntegrity = {
    uniqueRequestIds: new Set(historyIds).size === history.length,
    expectedRequestIds: history.length === 1000 && historyIds.every(id => expectedIds.has(id)),
    allAccepted: history.every(item => item.state === "ACCEPTED"),
    unitsMatch: history.every(item => item.units === "1"),
    unitPriceMatch: history.every(item => item.unitPrice === "5"),
    feeMatch: history.every(item => item.fee === "5"),
  };
  const closeList: Close = {
    user,
    epoch: EPOCH,
    providerA: deps.manifest.providerA,
    totalA: "5000",
    providerB: deps.manifest.providerB,
    totalB: "0",
  };
  const closeSignatures = await deps.actors.signClose(closeList);
  const closeDigest = TypedDataEncoder.hash(domain(deps.manifest), closeTypes, closeList);
  const noPendingTicket = history.length === 1000
    && historyIntegrity.allAccepted
    && latest.voucher.nonce === "1000"
    && latest.voucher.cumulativeAmount === "5000";
  await save("s2-history.json", {
    count: history.length,
    totalFee: historyFee,
    first: history[0] ?? null,
    last: history[history.length - 1] ?? null,
    latest,
    digest,
    integrity: historyIntegrity,
    closeCheck: { list: closeList, signatures: closeSignatures, digest: closeDigest },
    elapsedMs: Date.now() - started,
  });
  await save("s2-account-after-confirm.json", account);

  const tamperedAmount = structuredClone(latest);
  tamperedAmount.voucher.cumulativeAmount = (BigInt(latest.voucher.cumulativeAmount) + 1n).toString();
  let amountRejected = false;
  let amountError: string | null = null;
  try {
    await deps.chain.settle("A", tamperedAmount);
  } catch (error) {
    amountRejected = true;
    amountError = messageOf(error);
  }
  const afterTamperedAmount = await deps.chain.snapshot(user);

  const tamperedProvider = structuredClone(latest);
  tamperedProvider.voucher.provider = deps.manifest.providerB;
  let providerRejected = false;
  let providerError: string | null = null;
  try {
    await deps.chain.settle("B", tamperedProvider);
  } catch (error) {
    providerRejected = true;
    providerError = messageOf(error);
  }
  const afterTamperedProvider = await deps.chain.snapshot(user);

  const beforeValid = await deps.chain.snapshot(user);
  const validSettle = await deps.chain.settle("A", latest);
  const afterValid = await deps.chain.snapshot(user);
  let replayRejected = false;
  let replayError: string | null = null;
  try {
    await deps.chain.settle("A", latest);
  } catch (error) {
    replayRejected = true;
    replayError = messageOf(error);
  }
  const afterReplay = await deps.chain.snapshot(user);
  const providerBalance = await deps.chain.tokenBalance(deps.manifest.providerA);

  await save("s2-tamper.json", {
    amount: { rejected: amountRejected, error: amountError, snapshot: afterTamperedAmount },
    provider: { rejected: providerRejected, error: providerError, snapshot: afterTamperedProvider },
  });
  await save("s2-receipts.json", {
    valid: validSettle,
    replay: { rejected: replayRejected, error: replayError },
  });
  await save("s2-snapshot-after.json", afterReplay);

  const actual = {
    deposit: "10000",
    calls: usages.length,
    totalFee,
    historyCount: history.length,
    historyFeeSum: historyFee,
    historyIntegrity,
    noPendingTicket,
    latestA: ticketSummary(latest),
    accountAfterConfirm: account,
    tamperedAmount: { rejected: amountRejected, settledA: afterTamperedAmount.settledA },
    tamperedProvider: { rejected: providerRejected, settledB: afterTamperedProvider.settledB },
    validSettle: { status: validSettle.status, amount: amountOf(beforeValid.settledA, afterValid.settledA) },
    replay: { rejected: replayRejected, settledA: afterReplay.settledA },
    snapshotAfter: summary(afterReplay),
    providerAReceived: providerBalance,
    performance: { elapsedMs: Date.now() - started },
  };
  return { actual, evidence: files };
};

export const s3: Scenario = async deps => {
  const files: string[] = [];
  const save = async (name: string, data: unknown) => {
    await deps.evidence(name, data);
    files.push(name);
  };
  const user = deps.manifest.user;
  const first = await invoke(deps, "s3-first", "A", "45", "100", "6000");
  const before = await deps.chain.snapshot(user);
  await save("s3-first-ticket.json", {
    ticket: first.ticket,
    digest: voucherDigest(deps.manifest, first.ticket.voucher),
    snapshot: before,
  });

  let automineOff = false;
  try {
    await deps.chain.setAutomine(false);
    automineOff = true;
    record(deps, "暂停自动出块并广播第一笔 45 兑付", "E");
    const broadcast = await deps.chain.broadcastSettle("A", first.ticket);
    const pendingReceipt = await deps.chain.receipt(broadcast.hash);
    const pendingTransaction = await deps.chain.transactionPending(broadcast.hash);

    const second = await invoke(deps, "s3-second", "A", "5", "100", "1000");
    const accountWhilePending = await deps.gateway.account(user);
    const snapshotWhilePending = await deps.chain.snapshot(user);
    await save("s3-pending.json", {
      hash: broadcast.hash,
      receipt: pendingReceipt,
      pendingTransaction,
      newTicket: second.ticket,
      newTicketDigest: voucherDigest(deps.manifest, second.ticket.voucher),
      snapshot: snapshotWhilePending,
      account: accountWhilePending,
    });

    await deps.chain.mine();
    await deps.chain.setAutomine(true);
    automineOff = false;
    const firstSettle = await deps.chain.waitReceipt(broadcast.hash);
    const snapshotAfterFirst = await deps.chain.snapshot(user);
    const syncTimeoutMs = deps.syncTimeoutMs ?? 30000;
    const accountAfterFirst = await poll(
      () => deps.gateway.account(user),
      value => value.settledA === snapshotAfterFirst.settledA
        && value.balance === snapshotAfterFirst.balance
        && BigInt(value.blockNumber) >= BigInt(snapshotAfterFirst.blockNumber),
      syncTimeoutMs,
    );

    const secondTicket = await deps.actors.latest(deps.manifest.providerA);
    if (!secondTicket) throw new Error("S3 第二张票没有登记");
    const secondSettle = await deps.chain.settle("A", secondTicket);
    const snapshotAfterSecond = await deps.chain.snapshot(user);
    const accountAfterSecond = await poll(
      () => deps.gateway.account(user),
      value => value.settledA === snapshotAfterSecond.settledA
        && value.balance === snapshotAfterSecond.balance
        && BigInt(value.blockNumber) >= BigInt(snapshotAfterSecond.blockNumber),
      syncTimeoutMs,
    );

    let replayOldRejected = false;
    let replayOldError: string | null = null;
    try {
      await deps.chain.settle("A", first.ticket);
    } catch (error) {
      replayOldRejected = true;
      replayOldError = messageOf(error);
    }
    let replayNewRejected = false;
    let replayNewError: string | null = null;
    try {
      await deps.chain.settle("A", secondTicket);
    } catch (error) {
      replayNewRejected = true;
      replayNewError = messageOf(error);
    }
    const afterReplay = await deps.chain.snapshot(user);
    const providerBalance = await deps.chain.tokenBalance(deps.manifest.providerA);

    await save("s3-receipts.json", {
      first: firstSettle,
      second: secondSettle,
      replayOld: { rejected: replayOldRejected, error: replayOldError },
      replayNew: { rejected: replayNewRejected, error: replayNewError },
    });
    await save("s3-snapshot-after-first.json", snapshotAfterFirst);
    await save("s3-account-after-first.json", accountAfterFirst);
    await save("s3-snapshot-after-second.json", snapshotAfterSecond);
    await save("s3-account-after-second.json", accountAfterSecond);
    await save("s3-snapshot-after-replay.json", afterReplay);

    const actual = {
      deposit: "10000",
      firstTicket: ticketSummary(first.ticket),
      pendingReceiptIsNull: pendingReceipt === null,
      pendingTransaction,
      snapshotWhilePending: summary(snapshotWhilePending),
      accountWhilePending,
      availableWhilePending: accountWhilePending.available,
      firstSettle: { status: firstSettle.status, amount: amountOf(before.settledA, snapshotAfterFirst.settledA) },
      snapshotAfterFirst: summary(snapshotAfterFirst),
      accountAfterFirst,
      availableAfterFirst: accountAfterFirst.available,
      secondTicket: ticketSummary(secondTicket),
      secondSettle: { status: secondSettle.status, amount: amountOf(snapshotAfterFirst.settledA, snapshotAfterSecond.settledA) },
      snapshotAfterSecond: summary(snapshotAfterSecond),
      availableAfterSecond: accountAfterSecond.available,
      replayOld: { rejected: replayOldRejected },
      replayNew: { rejected: replayNewRejected },
      snapshotAfterReplay: summary(afterReplay),
      providerAReceived: providerBalance,
      transactionHash: broadcast.hash,
    };
    return { actual, evidence: files };
  } finally {
    if (automineOff) await deps.chain.setAutomine(true);
  }
};

export const s4a: Scenario = async deps => {
  const files: string[] = [];
  const save = async (name: string, data: unknown) => {
    await deps.evidence(name, data);
    files.push(name);
  };
  const user = deps.manifest.user;
  const prepared = await prepareS4(deps, save);
  record(deps, "停单并等待关账清单", "E");
  const preparation = await deps.gateway.prepareClose(user, EPOCH);
  if (preparation.status !== "READY") {
    throw new Error("关账清单未就绪，仍有在途请求：" + preparation.pendingIds.join(","));
  }
  const list: Close = preparation.list;
  record(deps, "两家商家分别签署同一份清单", "providerA", { totalA: list.totalA, totalB: list.totalB });
  const signatures = await deps.actors.signClose(list);
  const verified = await deps.chain.verifyClose(list, signatures.sigA, signatures.sigB);
  const digest = TypedDataEncoder.hash(domain(deps.manifest), closeTypes, list);
  await save("s4a-close.json", { list, signatures, digest, verified });
  const accountClosing = await poll(
    () => deps.gateway.account(user),
    value => value.gate === "CLOSING" && value.available === null,
    deps.syncTimeoutMs ?? 30000,
  );
  const before = await deps.chain.snapshot(user);
  await save("s4a-snapshot-before-exit.json", before);
  record(deps, "主钱包提交协同清退", "user");
  const exit = await deps.chain.cooperativeExit(list, signatures.sigA, signatures.sigB, [prepared.bTicket]);
  const after = await deps.chain.snapshot(user);
  const accountAfter = await poll(
    () => deps.gateway.account(user),
    value => value.phase === "CLOSED" && value.gate === "CLOSED",
    deps.syncTimeoutMs ?? 30000,
  );
  const balances = {
    providerA: await deps.chain.tokenBalance(deps.manifest.providerA),
    providerB: await deps.chain.tokenBalance(deps.manifest.providerB),
    user: await deps.chain.tokenBalance(user),
    vault: await deps.chain.vaultTokenBalance(),
  };
  const sum = (BigInt(balances.providerA) + BigInt(balances.providerB)
    + BigInt(balances.user) + BigInt(balances.vault)).toString();
  await save("s4a-receipt.json", { exit, snapshot: after, balances, account: accountAfter });

  const actual = {
    deposit: "10000",
    prep: {
      latestA: ticketSummary(prepared.aTicket),
      latestB: ticketSummary(prepared.bTicket),
    },
    snapshotBeforeExit: summary(before),
    accountBeforeExit: prepared.account,
    close: {
      totalA: list.totalA,
      totalB: list.totalB,
      sigAValid: verified.sigAValid,
      sigBValid: verified.sigBValid,
      sameDigest: verified.sameDigest,
    },
    accountAfterClosing: { gate: accountClosing.gate, available: accountClosing.available },
    exit: { status: exit.status },
    snapshotAfter: summary(after),
    balances,
    sum,
  };
  return { actual, evidence: files };
};

export const s4b: Scenario = async deps => {
  const files: string[] = [];
  const save = async (name: string, data: unknown) => {
    await deps.evidence(name, data);
    files.push(name);
  };
  const user = deps.manifest.user;
  const prepared = await prepareS4(deps, save);
  record(deps, "停掉 E 启动的网关并核对端口", "E");
  await deps.gatewayControl.stop();
  const reachableAfterStop = await deps.gatewayControl.reachable();
  let chainReadableAfterStop = true;
  try {
    await deps.chain.snapshot(user);
  } catch {
    chainReadableAfterStop = false;
  }
  let gatewayError: string | null = null;
  let gatewayAvailable: string | null | undefined = null;
  try {
    const account = await deps.gateway.account(user);
    gatewayAvailable = account.available;
  } catch (error) {
    gatewayError = messageOf(error);
    gatewayAvailable = null;
  }
  const bTicket = await deps.actors.latest(deps.manifest.providerB);
  if (!bTicket) throw new Error("网关停止后 B 的本地库没有可提交的票");
  await save("s4b-offline.json", {
    reachable: reachableAfterStop,
    chainReadable: chainReadableAfterStop,
    gatewayError,
    gatewayAvailable,
    bTicket,
  });
  if (reachableAfterStop) throw new Error("网关停止后 3001 仍可连接");
  if (!chainReadableAfterStop) throw new Error("网关停止后链上快照不可读");

  record(deps, "主钱包直接申请冻结", "user");
  const freeze = await deps.chain.freeze();
  const afterFreeze = await deps.chain.snapshot(user);
  const deadline = afterFreeze.deadline;
  const deadlineDelta = (BigInt(deadline) - BigInt(freeze.blockTimestamp)).toString();
  await save("s4b-freeze.json", { freeze, snapshot: afterFreeze, deadlineDelta });

  let earlyRejected = false;
  let earlyError: string | null = null;
  try {
    await deps.chain.withdraw();
  } catch (error) {
    earlyRejected = true;
    earlyError = messageOf(error);
  }
  const afterEarly = await deps.chain.snapshot(user);
  await save("s4b-early-withdraw.json", { earlyRejected, earlyError, snapshot: afterEarly });

  record(deps, "B 在窗口内直接交票", "providerB");
  const settleB = await deps.chain.settle("B", bTicket);
  const afterB = await deps.chain.snapshot(user);
  const withinWindow = BigInt(settleB.blockTimestamp) < BigInt(deadline);

  await deps.chain.advanceTo(deadline);
  record(deps, "到截止时间后主钱包提款", "user");
  const withdraw = await deps.chain.withdraw();
  const afterWithdraw = await deps.chain.snapshot(user);
  const atOrAfter = BigInt(withdraw.blockTimestamp) >= BigInt(deadline);
  const balances = {
    providerA: await deps.chain.tokenBalance(deps.manifest.providerA),
    providerB: await deps.chain.tokenBalance(deps.manifest.providerB),
    user: await deps.chain.tokenBalance(user),
    vault: await deps.chain.vaultTokenBalance(),
  };
  const sum = (BigInt(balances.providerA) + BigInt(balances.providerB)
    + BigInt(balances.user) + BigInt(balances.vault)).toString();
  await save("s4b-receipts.json", {
    settleB, afterB, withdraw, afterWithdraw, balances,
  });

  const actual = {
    deposit: "10000",
    prep: {
      latestA: ticketSummary(prepared.aTicket),
      latestB: ticketSummary(prepared.bTicket),
    },
    gatewayStopped: { reachable: reachableAfterStop },
    chainReadableAfterStop,
    freeze: { status: freeze.status },
    deadline: { delta: deadlineDelta },
    earlyWithdraw: { rejected: earlyRejected },
    snapshotAfterEarly: summary(afterEarly),
    settleB: { status: settleB.status, amount: amountOf(afterFreeze.settledB, afterB.settledB) },
    settleBWithinWindow: withinWindow,
    snapshotAfterB: summary(afterB),
    withdraw: {
      status: withdraw.status,
      amount: (BigInt(afterB.balance) - BigInt(afterWithdraw.balance)).toString(),
    },
    withdrawAfterDeadline: atOrAfter,
    snapshotAfter: summary(afterWithdraw),
    balances,
    sum,
    gatewayOffline: { reachable: reachableAfterStop, available: gatewayAvailable ?? null },
  };
  return { actual, evidence: files };
};

export const scenarios: Record<string, Scenario> = {
  BASIC: basic,
  S1: s1,
  S2: s2,
  S3: s3,
  S4A: s4a,
  S4B: s4b,
};

export async function runScenario(caseId: keyof typeof scenarios, deps: LabDeps): Promise<ScenarioObservation> {
  return scenarios[caseId](deps);
}
