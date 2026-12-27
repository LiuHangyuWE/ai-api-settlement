import test from "node:test";
import assert from "node:assert/strict";
import { Wallet } from "ethers";
import type { BaseContract } from "ethers";
import { deploy, isolatedChain } from "../../../testing/evm.ts";
import { closeTypes, domain } from "../../../protocol/typed.ts";

type SnapshotState = {
  blockNumber: bigint;
  epoch: bigint;
  session: string;
  phase: bigint;
  deadline: bigint;
  balance: bigint;
  settledA: bigint;
  settledB: bigint;
};

type CloseList = {
  user: string;
  epoch: bigint;
  providerA: string;
  totalA: bigint;
  providerB: string;
  totalB: bigint;
};

type Signable = ReturnType<typeof Wallet.createRandom>;
type Ticket = {
  voucher: {
    user: string;
    provider: string;
    epoch: bigint;
    nonce: bigint;
    cumulativeAmount: bigint;
  };
  signature: string;
};

async function setup() {
  const chain = await isolatedChain();
  const a = Wallet.createRandom();
  const b = Wallet.createRandom();
  const contract = await deploy(await chain.rpc.getSigner(), "exit/test/ExitHarness.sol", "ExitHarness", [
    a.address,
    b.address,
  ]);
  const vault = await contract.getAddress();
  const chainId = (await chain.rpc.getNetwork()).chainId;
  return {
    ...chain,
    a,
    b,
    contract,
    vault,
    chainId,
    d: domain({ chainId: chainId.toString(), vault }),
  };
}

async function read(c: BaseContract, user: string): Promise<SnapshotState> {
  return (await c.getFunction("read")(user)) as SnapshotState;
}

async function seed(
  c: BaseContract,
  user: string,
  over: Partial<SnapshotState> = {},
  failOnCall = 0,
): Promise<void> {
  const state: SnapshotState = {
    blockNumber: 1n,
    epoch: 1n,
    session: user,
    phase: 1n,
    deadline: 0n,
    balance: 10_000n,
    settledA: 0n,
    settledB: 0n,
    ...over,
  };
  await (await c.getFunction("seed")(user, state, failOnCall)).wait();
}

async function calls(c: BaseContract): Promise<bigint> {
  return (await c.getFunction("calls")()) as bigint;
}

async function refunded(c: BaseContract, user: string): Promise<bigint> {
  return (await c.getFunction("refunded")(user)) as bigint;
}

function closeList(
  user: string,
  epoch: bigint,
  a: string,
  b: string,
  totalA: bigint,
  totalB: bigint,
): CloseList {
  return { user, epoch, providerA: a, totalA, providerB: b, totalB };
}

// ExitHarness 不验证消费票签名也不转 ERC-20，票面签名字段留空即可；真实签名核验由 A 的支付路径负责。
function ticket(user: string, provider: string, epoch: bigint, nonce: bigint, cumulativeAmount: bigint): Ticket {
  return { voucher: { user, provider, epoch, nonce, cumulativeAmount }, signature: "0x" };
}

async function signBoth(d: ReturnType<typeof domain>, a: Signable, b: Signable, list: CloseList) {
  return {
    sigA: await a.signTypedData(d, closeTypes, list),
    sigB: await b.signTypedData(d, closeTypes, list),
  };
}

async function expectMinedRevert(pending: Promise<{ wait(): Promise<unknown> }>): Promise<void> {
  let tx: { wait(): Promise<unknown> };
  try {
    tx = await pending;
  } catch (error) {
    if (!/revert/i.test(String(error))) throw error;
    return;
  }
  try {
    await tx.wait();
  } catch (error) {
    if (!/revert/i.test(String(error))) throw error;
    return;
  }
  throw new assert.AssertionError({ message: "预期交易回滚，但交易成功" });
}

test("B 冻结 | 只冻结调用者本人的活跃账户，截止为区块时间加 86400 秒", async () => {
  const ctx = await setup();
  try {
    const { rpc, contract } = ctx;
    const userSigner = await rpc.getSigner(1);
    const otherSigner = await rpc.getSigner(2);
    const user = contract.connect(userSigner);
    const other = contract.connect(otherSigner);
    const userAddr = await userSigner.getAddress();
    const otherAddr = await otherSigner.getAddress();

    await seed(contract, userAddr, { phase: 1n, balance: 5000n, settledA: 5000n });
    await seed(contract, otherAddr, { phase: 1n, balance: 7000n });

    const receipt = await (await user.getFunction("freeze")()).wait();
    assert.ok(receipt);
    const block = await rpc.getBlock(receipt.blockNumber);
    assert.ok(block);

    const stored = await read(contract, userAddr);
    const freezeTs = BigInt(block.timestamp);
    assert.equal(stored.phase, 2n);
    assert.equal(stored.deadline, freezeTs + 86400n);
    assert.equal(stored.deadline - freezeTs, 86400n);

    // 调用者只改自己的账户，另一名活跃用户不受影响。
    const untouched = await read(contract, otherAddr);
    assert.equal(untouched.phase, 1n);
    assert.equal(untouched.deadline, 0n);

    // 重复冻结不能延长期限。
    const deadline = stored.deadline;
    await assert.rejects(user.getFunction("freeze")());
    const again = await read(contract, userAddr);
    assert.equal(again.phase, 2n);
    assert.equal(again.deadline, deadline);

    // 非活跃账户不能冻结。
    await seed(contract, otherAddr, { phase: 3n, balance: 0n });
    await assert.rejects(other.getFunction("freeze")());
  } finally {
    await ctx.close();
  }
});

test("B 双方清退 | 无差额的 A 跳过，只兑付 B 尾款并清退", async () => {
  const ctx = await setup();
  try {
    const { rpc, contract, a, b, d } = ctx;
    const userSigner = await rpc.getSigner(1);
    const userAddr = await userSigner.getAddress();
    const user = contract.connect(userSigner);

    await seed(contract, userAddr, { phase: 1n, epoch: 1n, balance: 5000n, settledA: 5000n, settledB: 0n });
    const list = closeList(userAddr, 1n, a.address, b.address, 5000n, 1500n);
    const sigs = await signBoth(d, a, b, list);
    const bTicket = ticket(userAddr, b.address, 1n, 1n, 1500n);

    const receipt = await (await user.getFunction("cooperativeExit")(list, sigs.sigA, sigs.sigB, [bTicket])).wait();
    assert.ok(receipt);

    const stored = await read(contract, userAddr);
    assert.equal(stored.phase, 3n);
    assert.equal(stored.balance, 0n);
    assert.equal(stored.settledA, 5000n);
    assert.equal(stored.settledB, 1500n);
    assert.equal(stored.deadline, 0n);
    assert.equal(await calls(contract), 1n);
    assert.equal(await refunded(contract, userAddr), 3500n);
  } finally {
    await ctx.close();
  }
});

test("B 双方清退 | 仅 A 有尾款时跳过无差额的 B，只兑付 A 并清退", async () => {
  const ctx = await setup();
  try {
    const { rpc, contract, a, b, d } = ctx;
    const userSigner = await rpc.getSigner(1);
    const userAddr = await userSigner.getAddress();
    const user = contract.connect(userSigner);

    await seed(contract, userAddr, { phase: 1n, epoch: 1n, balance: 5500n, settledA: 4500n, settledB: 1500n });
    const list = closeList(userAddr, 1n, a.address, b.address, 5000n, 1500n);
    const sigs = await signBoth(d, a, b, list);
    const a50 = ticket(userAddr, a.address, 1n, 2n, 5000n);

    const receipt = await (await user.getFunction("cooperativeExit")(list, sigs.sigA, sigs.sigB, [a50])).wait();
    assert.ok(receipt);

    const stored = await read(contract, userAddr);
    assert.equal(stored.phase, 3n);
    assert.equal(stored.balance, 0n);
    assert.equal(stored.settledA, 5000n);
    assert.equal(stored.settledB, 1500n);
    assert.equal(stored.deadline, 0n);
    assert.equal(await calls(contract), 1n);
    assert.equal(await refunded(contract, userAddr), 5000n);

    // 已清退账户不可再冻结或提款，也不会二次退款。
    await expectMinedRevert(user.getFunction("freeze")({ gasLimit: 300_000n }));
    await expectMinedRevert(user.getFunction("withdraw")({ gasLimit: 300_000n }));
    const closed = await read(contract, userAddr);
    assert.equal(closed.phase, 3n);
    assert.equal(await refunded(contract, userAddr), 5000n);
  } finally {
    await ctx.close();
  }
});

test("B 双方清退 | 两家均有尾款时按 A、B 次序支付并退款，无尾款时全部跳过", async () => {
  const ctx = await setup();
  try {
    const { rpc, contract, a, b, d } = ctx;
    const userSigner = await rpc.getSigner(1);
    const userAddr = await userSigner.getAddress();
    const user = contract.connect(userSigner);

    await seed(contract, userAddr, { phase: 1n, epoch: 1n, balance: 5500n, settledA: 4500n, settledB: 0n });
    const list = closeList(userAddr, 1n, a.address, b.address, 5000n, 1500n);
    const sigs = await signBoth(d, a, b, list);
    const a50 = ticket(userAddr, a.address, 1n, 2n, 5000n);
    const b15 = ticket(userAddr, b.address, 1n, 1n, 1500n);

    await (await user.getFunction("cooperativeExit")(list, sigs.sigA, sigs.sigB, [a50, b15])).wait();
    let stored = await read(contract, userAddr);
    assert.equal(stored.phase, 3n);
    assert.equal(stored.balance, 0n);
    assert.equal(stored.settledA, 5000n);
    assert.equal(stored.settledB, 1500n);
    assert.equal(await calls(contract), 2n);
    assert.equal(await refunded(contract, userAddr), 3500n);

    // 两家都没有正差额时不需要任何支票，一次退款清退。
    await seed(contract, userAddr, { phase: 1n, epoch: 1n, balance: 7000n, settledA: 5000n, settledB: 1500n });
    const settled = closeList(userAddr, 1n, a.address, b.address, 5000n, 1500n);
    const settledSigs = await signBoth(d, a, b, settled);
    await (await user.getFunction("cooperativeExit")(settled, settledSigs.sigA, settledSigs.sigB, [])).wait();
    stored = await read(contract, userAddr);
    assert.equal(stored.phase, 3n);
    assert.equal(stored.balance, 0n);
    assert.equal(stored.settledA, 5000n);
    assert.equal(stored.settledB, 1500n);
    assert.equal(await calls(contract), 0n);
    assert.equal(await refunded(contract, userAddr), 7000n);
  } finally {
    await ctx.close();
  }
});

test("B 双方清退 | 第二次内部兑付失败时水位、余额、退款和调用计数整笔回滚", async () => {
  const ctx = await setup();
  try {
    const { rpc, contract, a, b, d } = ctx;
    const userSigner = await rpc.getSigner(1);
    const userAddr = await userSigner.getAddress();
    const user = contract.connect(userSigner);

    await seed(
      contract,
      userAddr,
      { phase: 1n, epoch: 1n, balance: 5500n, settledA: 4500n, settledB: 0n },
      2,
    );
    const list = closeList(userAddr, 1n, a.address, b.address, 5000n, 1500n);
    const sigs = await signBoth(d, a, b, list);
    const a50 = ticket(userAddr, a.address, 1n, 2n, 5000n);
    const b15 = ticket(userAddr, b.address, 1n, 1n, 1500n);

    await expectMinedRevert(
      user.getFunction("cooperativeExit")(list, sigs.sigA, sigs.sigB, [a50, b15], { gasLimit: 1_000_000n }),
    );

    const stored = await read(contract, userAddr);
    assert.equal(stored.phase, 1n);
    assert.equal(stored.epoch, 1n);
    assert.equal(stored.balance, 5500n);
    assert.equal(stored.settledA, 4500n);
    assert.equal(stored.settledB, 0n);
    assert.equal(stored.deadline, 0n);
    assert.equal(await calls(contract), 0n);
    assert.equal(await refunded(contract, userAddr), 0n);

    // 回滚后账户仍活跃，用户依然可以单方冻结。
    await (await user.getFunction("freeze")()).wait();
    assert.equal((await read(contract, userAddr)).phase, 2n);
  } finally {
    await ctx.close();
  }
});

test("B 清单校验 | 缺签、错签、错误域、冒充他人、错轮次、错商家顺序或水位回退均整笔回滚", async () => {
  const ctx = await setup();
  try {
    const { rpc, contract, a, b, d, vault, chainId } = ctx;
    const userSigner = await rpc.getSigner(1);
    const attackerSigner = await rpc.getSigner(2);
    const userAddr = await userSigner.getAddress();
    const attackerAddr = await attackerSigner.getAddress();
    const user = contract.connect(userSigner);
    const attacker = contract.connect(attackerSigner);

    const base: Partial<SnapshotState> = { phase: 1n, epoch: 1n, balance: 5500n, settledA: 4500n, settledB: 0n };
    const reset = async (over: Partial<SnapshotState> = {}) => seed(contract, userAddr, { ...base, ...over });
    const assertPristine = async () => {
      const s = await read(contract, userAddr);
      assert.equal(s.phase, 1n);
      assert.equal(s.epoch, 1n);
      assert.equal(s.balance, 5500n);
      assert.equal(s.settledA, 4500n);
      assert.equal(s.settledB, 0n);
      assert.equal(await calls(contract), 0n);
      assert.equal(await refunded(contract, userAddr), 0n);
    };
    const failClose = async (l: CloseList, sa: string, sb: string, tickets: Ticket[]) => {
      await expectMinedRevert(
        user.getFunction("cooperativeExit")(l, sa, sb, tickets, { gasLimit: 1_000_000n }),
      );
    };

    const good = closeList(userAddr, 1n, a.address, b.address, 5000n, 1500n);
    const goodSigs = await signBoth(d, a, b, good);
    const a50 = ticket(userAddr, a.address, 1n, 2n, 5000n);
    const b15 = ticket(userAddr, b.address, 1n, 1n, 1500n);

    // 缺少任一家签名。
    await reset();
    await failClose(good, "0x", goodSigs.sigB, [a50, b15]);
    await assertPristine();
    await failClose(good, goodSigs.sigA, "0x", [a50, b15]);
    await assertPristine();

    // 签名者不对或两份签名互换。
    await failClose(good, await b.signTypedData(d, closeTypes, good), goodSigs.sigB, [a50, b15]);
    await assertPristine();
    await failClose(good, goodSigs.sigB, goodSigs.sigA, [a50, b15]);
    await assertPristine();

    // 签名域绑定了链 ID 与实际合约地址。
    const wrongChain = domain({ chainId: (chainId + 1n).toString(), vault });
    const wrongChainSigs = await signBoth(wrongChain, a, b, good);
    await failClose(good, wrongChainSigs.sigA, wrongChainSigs.sigB, [a50, b15]);
    await assertPristine();
    const wrongVault = domain({ chainId: chainId.toString(), vault: attackerAddr });
    const wrongVaultSigs = await signBoth(wrongVault, a, b, good);
    await failClose(good, wrongVaultSigs.sigA, wrongVaultSigs.sigB, [a50, b15]);
    await assertPristine();

    // 清单用户不是调用者，或他人冒充用户调用。
    const otherUserList = closeList(attackerAddr, 1n, a.address, b.address, 5000n, 1500n);
    const otherUserSigs = await signBoth(d, a, b, otherUserList);
    await failClose(otherUserList, otherUserSigs.sigA, otherUserSigs.sigB, [a50, b15]);
    await assertPristine();

    await seed(contract, attackerAddr, { phase: 1n, epoch: 1n, balance: 9000n });
    await expectMinedRevert(
      attacker.getFunction("cooperativeExit")(good, goodSigs.sigA, goodSigs.sigB, [a50, b15], {
        gasLimit: 1_000_000n,
      }),
    );
    await assertPristine();
    assert.equal((await read(contract, attackerAddr)).phase, 1n);
    assert.equal((await read(contract, attackerAddr)).balance, 9000n);

    // 错误轮次。
    const wrongEpoch = closeList(userAddr, 2n, a.address, b.address, 5000n, 1500n);
    const wrongEpochSigs = await signBoth(d, a, b, wrongEpoch);
    await failClose(wrongEpoch, wrongEpochSigs.sigA, wrongEpochSigs.sigB, [a50, b15]);
    await assertPristine();

    // 商家顺序被调换，即使两份签名都对应调换后的清单也失败。
    const swapped = closeList(userAddr, 1n, b.address, a.address, 1500n, 5000n);
    const swappedSigs = {
      sigA: await b.signTypedData(d, closeTypes, swapped),
      sigB: await a.signTypedData(d, closeTypes, swapped),
    };
    await failClose(swapped, swappedSigs.sigA, swappedSigs.sigB, [
      ticket(userAddr, b.address, 1n, 1n, 1500n),
      ticket(userAddr, a.address, 1n, 2n, 5000n),
    ]);
    await assertPristine();

    // 最终累计额低于已结水位。
    const lowA = closeList(userAddr, 1n, a.address, b.address, 4400n, 1500n);
    const lowASigs = await signBoth(d, a, b, lowA);
    await failClose(lowA, lowASigs.sigA, lowASigs.sigB, [a50, b15]);
    await assertPristine();

    await reset({ settledB: 1000n });
    const lowB = closeList(userAddr, 1n, a.address, b.address, 5000n, 900n);
    const lowBSigs = await signBoth(d, a, b, lowB);
    await failClose(lowB, lowBSigs.sigA, lowBSigs.sigB, [a50, b15]);
    const afterLowB = await read(contract, userAddr);
    assert.equal(afterLowB.phase, 1n);
    assert.equal(afterLowB.balance, 5500n);
    assert.equal(afterLowB.settledA, 4500n);
    assert.equal(afterLowB.settledB, 1000n);
    assert.equal(await calls(contract), 0n);
    assert.equal(await refunded(contract, userAddr), 0n);

    // 只有活跃账户可以协同清退。
    await reset({ phase: 2n, deadline: 123n });
    await failClose(good, goodSigs.sigA, goodSigs.sigB, [a50, b15]);
    const frozen = await read(contract, userAddr);
    assert.equal(frozen.phase, 2n);
    assert.equal(frozen.deadline, 123n);
    assert.equal(frozen.balance, 5500n);
    assert.equal(await calls(contract), 0n);
    assert.equal(await refunded(contract, userAddr), 0n);
  } finally {
    await ctx.close();
  }
});

test("B 支票校验 | 缺票、多票、错序及票面字段不符时整笔回滚", async () => {
  const ctx = await setup();
  try {
    const { rpc, contract, a, b, d } = ctx;
    const userSigner = await rpc.getSigner(1);
    const attackerSigner = await rpc.getSigner(2);
    const userAddr = await userSigner.getAddress();
    const attackerAddr = await attackerSigner.getAddress();
    const user = contract.connect(userSigner);

    const base: Partial<SnapshotState> = { phase: 1n, epoch: 1n, balance: 5500n, settledA: 4500n, settledB: 0n };
    const reset = async (over: Partial<SnapshotState> = {}) => seed(contract, userAddr, { ...base, ...over });
    const assertPristine = async () => {
      const s = await read(contract, userAddr);
      assert.equal(s.phase, 1n);
      assert.equal(s.epoch, 1n);
      assert.equal(s.balance, 5500n);
      assert.equal(s.settledA, 4500n);
      assert.equal(s.settledB, 0n);
      assert.equal(await calls(contract), 0n);
      assert.equal(await refunded(contract, userAddr), 0n);
    };

    const good = closeList(userAddr, 1n, a.address, b.address, 5000n, 1500n);
    const sigs = await signBoth(d, a, b, good);
    const a50 = ticket(userAddr, a.address, 1n, 2n, 5000n);
    const b15 = ticket(userAddr, b.address, 1n, 1n, 1500n);

    const failTickets = async (tickets: Ticket[]) => {
      await expectMinedRevert(
        user.getFunction("cooperativeExit")(good, sigs.sigA, sigs.sigB, tickets, { gasLimit: 1_000_000n }),
      );
      await assertPristine();
    };

    // 缺票：两家都有正差额，少一张或多一张都失败。
    await reset();
    await failTickets([]);
    await failTickets([a50]);

    // 没有差额的商家不应提供支票。
    await reset();
    const noDeltaA = closeList(userAddr, 1n, a.address, b.address, 4500n, 1500n);
    const noDeltaASigs = await signBoth(d, a, b, noDeltaA);
    await expectMinedRevert(
      user.getFunction("cooperativeExit")(
        noDeltaA,
        noDeltaASigs.sigA,
        noDeltaASigs.sigB,
        [b15, ticket(userAddr, a.address, 1n, 2n, 4500n)],
        { gasLimit: 1_000_000n },
      ),
    );
    await assertPristine();

    const noDeltaBoth = closeList(userAddr, 1n, a.address, b.address, 4500n, 0n);
    const noDeltaBothSigs = await signBoth(d, a, b, noDeltaBoth);
    await expectMinedRevert(
      user.getFunction("cooperativeExit")(
        noDeltaBoth,
        noDeltaBothSigs.sigA,
        noDeltaBothSigs.sigB,
        [ticket(userAddr, a.address, 1n, 2n, 4500n)],
        { gasLimit: 1_000_000n },
      ),
    );
    await assertPristine();

    // 两家均有差额时支票必须按 A、B 次序排列。
    await failTickets([b15, a50]);

    // 票面用户、轮次、商家或最终金额任一不符都失败。
    await failTickets([ticket(attackerAddr, a.address, 1n, 2n, 5000n), b15]);
    await failTickets([ticket(userAddr, a.address, 2n, 2n, 5000n), b15]);
    await failTickets([ticket(userAddr, b.address, 1n, 2n, 5000n), b15]);
    await failTickets([ticket(userAddr, a.address, 1n, 2n, 4900n), b15]);

    // 第一张支票已支付后，第二张票面不符也必须整笔回滚。
    await failTickets([a50, ticket(userAddr, b.address, 1n, 1n, 1400n)]);
  } finally {
    await ctx.close();
  }
});

test("B 到期边界 | 截止前一秒失败，截止时与截止后一秒成功", async () => {
  const ctx = await setup();
  try {
    const { rpc, helpers, contract } = ctx;
    const cases = [
      { offset: -1n, ok: false },
      { offset: 0n, ok: true },
      { offset: 1n, ok: true },
    ];

    for (let i = 0; i < cases.length; i++) {
      const scenario = cases[i];
      const signer = await rpc.getSigner(i + 1);
      const userAddr = await signer.getAddress();
      const user = contract.connect(signer);

      // 每个边界都从独立的活跃账户初态开始。
      await seed(contract, userAddr, { phase: 1n, epoch: 1n, balance: 5000n, settledA: 5000n, settledB: 0n });

      const freezeReceipt = await (await user.getFunction("freeze")()).wait();
      assert.ok(freezeReceipt);
      const freezeBlock = await rpc.getBlock(freezeReceipt.blockNumber);
      assert.ok(freezeBlock);

      const frozen = await read(contract, userAddr);
      assert.equal(frozen.phase, 2n);
      assert.equal(frozen.deadline, BigInt(freezeBlock.timestamp) + 86400n);

      const target = frozen.deadline + scenario.offset;
      await helpers.time.setNextBlockTimestamp(Number(target));

      if (scenario.ok) {
        const receipt = await (await user.getFunction("withdraw")()).wait();
        assert.ok(receipt);
        const block = await rpc.getBlock(receipt.blockNumber);
        assert.ok(block);
        assert.equal(BigInt(block.timestamp), target);

        const stored = await read(contract, userAddr);
        assert.equal(stored.phase, 3n);
        assert.equal(stored.balance, 0n);
        assert.equal(stored.settledA, 5000n);
        assert.equal(stored.deadline, frozen.deadline);
        assert.equal(await refunded(contract, userAddr), 5000n);
        assert.equal(await calls(contract), 0n);
      } else {
        const blockBefore = await rpc.getBlockNumber();
        await expectMinedRevert(user.getFunction("withdraw")({ gasLimit: 300_000n }));

        // 失败的交易可能直接由 Hardhat 在发送时拒绝。无论是否留下区块，都核对
        // 本次目标区块时间的实际时间戳，不能用测试机系统时间代替链上时间。
        const blockAfter = await rpc.getBlockNumber();
        let proofBlock;
        if (blockAfter > blockBefore) {
          proofBlock = await rpc.getBlock(blockAfter);
        } else {
          const proof = await (await signer.sendTransaction({ to: userAddr, value: 0n })).wait();
          assert.ok(proof);
          proofBlock = await rpc.getBlock(proof.blockNumber);
        }
        assert.ok(proofBlock);
        assert.equal(BigInt(proofBlock.timestamp), target);

        const stored = await read(contract, userAddr);
        assert.equal(stored.phase, 2n);
        assert.equal(stored.deadline, frozen.deadline);
        assert.equal(stored.balance, 5000n);
        assert.equal(await refunded(contract, userAddr), 0n);
      }
    }
  } finally {
    await ctx.close();
  }
});

test("B 提款权限 | 未冻结、提前或重复提款失败，且只影响调用者本人", async () => {
  const ctx = await setup();
  try {
    const { rpc, helpers, contract } = ctx;
    const signer1 = await rpc.getSigner(1);
    const signer2 = await rpc.getSigner(2);
    const signer3 = await rpc.getSigner(3);
    const u1 = await signer1.getAddress();
    const u2 = await signer2.getAddress();
    const u3 = await signer3.getAddress();
    const c1 = contract.connect(signer1);
    const c2 = contract.connect(signer2);

    // 活跃账户未冻结，不能提款。
    await seed(contract, u1, { phase: 1n, balance: 5000n, settledA: 5000n });
    await expectMinedRevert(c1.getFunction("withdraw")({ gasLimit: 300_000n }));
    let s1 = await read(contract, u1);
    assert.equal(s1.phase, 1n);
    assert.equal(s1.balance, 5000n);
    assert.equal(await refunded(contract, u1), 0n);

    // 已冻结但未到截止时间，提前提款失败。
    const now = BigInt(await helpers.time.latest());
    await seed(contract, u2, { phase: 2n, deadline: now + 3600n, balance: 6000n });
    await expectMinedRevert(c2.getFunction("withdraw")({ gasLimit: 300_000n }));
    const s2 = await read(contract, u2);
    assert.equal(s2.phase, 2n);
    assert.equal(s2.deadline, now + 3600n);
    assert.equal(s2.balance, 6000n);
    assert.equal(await refunded(contract, u2), 0n);

    // 到期提款成功；另一名冻结用户不受影响。
    await seed(contract, u1, { phase: 2n, deadline: 0n, balance: 5000n, settledA: 5000n });
    await seed(contract, u3, { phase: 2n, deadline: now + 7200n, balance: 7000n });

    const receipt = await (await c1.getFunction("withdraw")()).wait();
    assert.ok(receipt);
    s1 = await read(contract, u1);
    assert.equal(s1.phase, 3n);
    assert.equal(s1.balance, 0n);
    assert.equal(s1.settledA, 5000n);
    assert.equal(await refunded(contract, u1), 5000n);

    // 重复提款失败，不会二次退款。
    await expectMinedRevert(c1.getFunction("withdraw")({ gasLimit: 300_000n }));
    s1 = await read(contract, u1);
    assert.equal(s1.phase, 3n);
    assert.equal(await refunded(contract, u1), 5000n);

    assert.equal((await read(contract, u2)).phase, 2n);
    assert.equal((await read(contract, u2)).balance, 6000n);
    assert.equal(await refunded(contract, u2), 0n);
    assert.equal((await read(contract, u3)).phase, 2n);
    assert.equal((await read(contract, u3)).balance, 7000n);
    assert.equal(await refunded(contract, u3), 0n);

    // 其他冻结账户的截止时间未到，仍不能提款。
    await expectMinedRevert(c2.getFunction("withdraw")({ gasLimit: 300_000n }));
  } finally {
    await ctx.close();
  }
});

test("B 失败恢复 | 协同清退失败后仍可单方冻结并到期提款", async () => {
  const ctx = await setup();
  try {
    const { rpc, helpers, contract, a, b, d } = ctx;
    const signer = await rpc.getSigner(1);
    const userAddr = await signer.getAddress();
    const user = contract.connect(signer);

    await seed(contract, userAddr, { phase: 1n, epoch: 1n, balance: 5000n, settledA: 5000n, settledB: 0n });
    const list = closeList(userAddr, 1n, a.address, b.address, 5000n, 1500n);
    const sigs = await signBoth(d, a, b, list);
    const b15 = ticket(userAddr, b.address, 1n, 1n, 1500n);

    // 故意缺 A 签名，使协同清退失败。
    await expectMinedRevert(
      user.getFunction("cooperativeExit")(list, "0x", sigs.sigB, [b15], { gasLimit: 1_000_000n }),
    );
    const unchanged = await read(contract, userAddr);
    assert.equal(unchanged.phase, 1n);
    assert.equal(unchanged.balance, 5000n);
    assert.equal(await calls(contract), 0n);

    // 合法单方冻结仍可用，期限为冻结交易所在区块时间加 86400 秒。
    const freezeReceipt = await (await user.getFunction("freeze")()).wait();
    assert.ok(freezeReceipt);
    const freezeBlock = await rpc.getBlock(freezeReceipt.blockNumber);
    assert.ok(freezeBlock);
    const frozen = await read(contract, userAddr);
    assert.equal(frozen.phase, 2n);
    assert.equal(frozen.deadline, BigInt(freezeBlock.timestamp) + 86400n);

    // 到期提款一次取回全部余款。
    await helpers.time.setNextBlockTimestamp(Number(frozen.deadline));
    const withdrawReceipt = await (await user.getFunction("withdraw")()).wait();
    assert.ok(withdrawReceipt);
    const withdrawBlock = await rpc.getBlock(withdrawReceipt.blockNumber);
    assert.ok(withdrawBlock);
    assert.equal(BigInt(withdrawBlock.timestamp), frozen.deadline);

    const closed = await read(contract, userAddr);
    assert.equal(closed.phase, 3n);
    assert.equal(closed.balance, 0n);
    assert.equal(closed.settledA, 5000n);
    assert.equal(await refunded(contract, userAddr), 5000n);
    assert.equal(await calls(contract), 0n);
  } finally {
    await ctx.close();
  }
});
