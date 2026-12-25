import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Contract,
  TypedDataEncoder,
  Wallet,
  ZeroAddress,
  getAddress,
  keccak256,
  AbiCoder,
  toUtf8Bytes,
  verifyTypedData,
  recoverAddress,
} from "ethers";
import type { Signer } from "ethers";
import { artifact, deploy, isolatedChain } from "../../../testing/evm.ts";
import { closeTypes, domain, voucherTypes } from "../../../protocol/typed.ts";
import type { Close, Manifest, SignedVoucher, Voucher } from "../../../protocol/v1.ts";
import { deployRun, validateRunId } from "../deploy.ts";
import type { LocalKeys } from "../deploy.ts";

const CLOSE_TYPEHASH = keccak256(
  toUtf8Bytes(
    "Close(address user,uint256 epoch,address providerA,uint256 totalA,address providerB,uint256 totalB)",
  ),
);

async function signVoucher(
  session: Pick<Signer, "signTypedData">,
  chainId: bigint,
  vaultAddress: string,
  voucher: Voucher,
): Promise<SignedVoucher> {
  const signature = await session.signTypedData(
    domain({ chainId: chainId.toString(), vault: vaultAddress }),
    voucherTypes,
    voucher,
  );
  return { voucher, signature };
}

function asContract(instance: Awaited<ReturnType<typeof deploy>>, signer: Signer): Contract {
  return (instance as unknown as Contract).connect(signer) as Contract;
}

test("A 业务自测 | TestToken 两位精度、VaultCore 构造校验与商家顺序保持", async () => {
  const { rpc, close } = await isolatedChain();
  try {
    const [deployer, user, other] = [
      await rpc.getSigner(0),
      await rpc.getSigner(1),
      await rpc.getSigner(2),
    ];
    const token = await deploy(deployer, "core/TestToken.sol", "TestToken", [
      await user.getAddress(),
      10_000n,
    ]);
    assert.equal(await token.getFunction("decimals")(), 2n);
    assert.equal(await token.getFunction("balanceOf")(await user.getAddress()), 10_000n);

    // 非 minter 不能铸币
    await assert.rejects(
      asContract(token, other).getFunction("mint")(await other.getAddress(), 100n),
    );
    await assert.rejects(token.getFunction("mint")(ZeroAddress, 100n));

    const tokenAddr = await token.getAddress();
    const w1 = Wallet.createRandom().address;
    const w2 = Wallet.createRandom().address;
    // 故意按地址数值降序作为 providerA, providerB，验证按部署顺序而非排序存储
    const [providerA, providerB] = BigInt(w1) > BigInt(w2) ? [w1, w2] : [w2, w1];

    await assert.rejects(
      deploy(deployer, "core/VaultCore.sol", "VaultCore", [ZeroAddress, providerA, providerB]),
    );
    await assert.rejects(
      deploy(deployer, "core/VaultCore.sol", "VaultCore", [tokenAddr, ZeroAddress, providerB]),
    );
    await assert.rejects(
      deploy(deployer, "core/VaultCore.sol", "VaultCore", [tokenAddr, providerA, ZeroAddress]),
    );
    await assert.rejects(
      deploy(deployer, "core/VaultCore.sol", "VaultCore", [tokenAddr, providerA, providerA]),
    );

    const harness = await deploy(deployer, "core/test/CoreHarness.sol", "CoreHarness", [
      tokenAddr,
      providerA,
      providerB,
    ]);
    const [storedA, storedB] = (await harness.getFunction("exposeProviders")()) as [string, string];
    assert.equal(getAddress(storedA), getAddress(providerA));
    assert.equal(getAddress(storedB), getAddress(providerB));
  } finally {
    await close();
  }
});

test("A 起步自测 | 授权入金 open 与 getAccountSnapshot 核对", async () => {
  const { rpc, close } = await isolatedChain();
  try {
    const [deployer, user, providerA, providerB] = [
      await rpc.getSigner(0),
      await rpc.getSigner(1),
      await rpc.getSigner(2),
      await rpc.getSigner(3),
    ];
    const userAddr = await user.getAddress();
    const session = Wallet.createRandom();

    const token = await deploy(deployer, "core/TestToken.sol", "TestToken", [userAddr, 10_000n]);
    const vault = await deploy(deployer, "core/VaultCore.sol", "VaultCore", [
      await token.getAddress(),
      await providerA.getAddress(),
      await providerB.getAddress(),
    ]);
    const vaultAddr = await vault.getAddress();

    // 开通前快照为 Empty
    const before = await vault.getFunction("getAccountSnapshot")(userAddr);
    assert.equal(before.epoch, 0n);
    assert.equal(before.phase, 0n);
    assert.equal(before.balance, 0n);
    assert.equal(before.settledA, 0n);
    assert.equal(before.settledB, 0n);

    // 未授权、金额 0、会话 0 地址均应拒绝
    await assert.rejects(asContract(vault, user).getFunction("open")(10_000n, session.address));
    await (await asContract(token, user).getFunction("approve")(vaultAddr, 10_000n)).wait();
    await assert.rejects(asContract(vault, user).getFunction("open")(0n, session.address));
    await assert.rejects(asContract(vault, user).getFunction("open")(10_000n, ZeroAddress));

    const tx = await asContract(vault, user).getFunction("open")(10_000n, session.address);
    const receipt = await tx.wait();
    assert.ok(receipt);

    assert.equal(await token.getFunction("balanceOf")(userAddr), 0n);
    assert.equal(await token.getFunction("balanceOf")(vaultAddr), 10_000n);

    const after = await vault.getFunction("getAccountSnapshot")(userAddr);
    assert.ok(after.blockNumber >= BigInt(receipt.blockNumber));
    assert.equal(after.epoch, 1n);
    assert.equal(getAddress(after.session), getAddress(session.address));
    assert.equal(after.phase, 1n); // Active
    assert.equal(after.deadline, 0n);
    assert.equal(after.balance, 10_000n);
    assert.equal(after.settledA, 0n);
    assert.equal(after.settledB, 0n);

    // 活跃期不能重复 open
    await (await token.getFunction("mint")(userAddr, 10_000n)).wait();
    await (await asContract(token, user).getFunction("approve")(vaultAddr, 10_000n)).wait();
    await assert.rejects(asContract(vault, user).getFunction("open")(10_000n, session.address));
  } finally {
    await close();
  }
});

test("A 完成判据 | 顺序结算 4500/5000、旧票同额票拒付及跳号 nonce=1000", async () => {
  const { rpc, close } = await isolatedChain();
  try {
    const [deployer, user, providerA, providerB] = [
      await rpc.getSigner(0),
      await rpc.getSigner(1),
      await rpc.getSigner(2),
      await rpc.getSigner(3),
    ];
    const userAddr = await user.getAddress();
    const providerAAddr = await providerA.getAddress();
    const providerBAddr = await providerB.getAddress();
    const session = Wallet.createRandom();

    const token = await deploy(deployer, "core/TestToken.sol", "TestToken", [userAddr, 10_000n]);
    const vault = await deploy(deployer, "core/VaultCore.sol", "VaultCore", [
      await token.getAddress(),
      providerAAddr,
      providerBAddr,
    ]);
    const vaultAddr = await vault.getAddress();
    const { chainId } = await rpc.getNetwork();

    await (await asContract(token, user).getFunction("approve")(vaultAddr, 10_000n)).wait();
    await (await asContract(vault, user).getFunction("open")(10_000n, session.address)).wait();

    const t4500 = await signVoucher(session, chainId, vaultAddr, {
      user: userAddr,
      provider: providerAAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "4500",
    });
    const t5000 = await signVoucher(session, chainId, vaultAddr, {
      user: userAddr,
      provider: providerAAddr,
      epoch: "1",
      nonce: "2",
      cumulativeAmount: "5000",
    });

    // 第 1 笔：累计 4500 -> 实收 4500
    await (await asContract(vault, providerA).getFunction("settle")(t4500)).wait();
    assert.equal(await token.getFunction("balanceOf")(providerAAddr), 4500n);
    assert.equal(await token.getFunction("balanceOf")(vaultAddr), 5500n);
    let snap = await vault.getFunction("getAccountSnapshot")(userAddr);
    assert.equal(snap.balance, 5500n);
    assert.equal(snap.settledA, 4500n);
    assert.equal(snap.settledB, 0n);

    // 第 2 笔：累计 5000 -> 差额实收 500
    await (await asContract(vault, providerA).getFunction("settle")(t5000)).wait();
    assert.equal(await token.getFunction("balanceOf")(providerAAddr), 5000n);
    assert.equal(await token.getFunction("balanceOf")(vaultAddr), 5000n);
    snap = await vault.getFunction("getAccountSnapshot")(userAddr);
    assert.equal(snap.balance, 5000n);
    assert.equal(snap.settledA, 5000n);

    // 第 3 笔：重交旧票 4500 -> 拒绝，余额和水位不变
    await assert.rejects(asContract(vault, providerA).getFunction("settle")(t4500));
    // 第 4 笔：重交同额票 5000 -> 拒绝，余额和水位不变
    await assert.rejects(asContract(vault, providerA).getFunction("settle")(t5000));
    assert.equal(await token.getFunction("balanceOf")(providerAAddr), 5000n);
    snap = await vault.getFunction("getAccountSnapshot")(userAddr);
    assert.equal(snap.balance, 5000n);
    assert.equal(snap.settledA, 5000n);

    // 允许第一张上链票跳过中间票号（nonce = 1000）
    const b1000 = await signVoucher(session, chainId, vaultAddr, {
      user: userAddr,
      provider: providerBAddr,
      epoch: "1",
      nonce: "1000",
      cumulativeAmount: "5000",
    });
    await (await asContract(vault, providerB).getFunction("settle")(b1000)).wait();
    assert.equal(await token.getFunction("balanceOf")(providerBAddr), 5000n);
    assert.equal(await token.getFunction("balanceOf")(vaultAddr), 0n);
    snap = await vault.getFunction("getAccountSnapshot")(userAddr);
    assert.equal(snap.balance, 0n);
    assert.equal(snap.settledA, 5000n);
    assert.equal(snap.settledB, 5000n);
  } finally {
    await close();
  }
});

test("A 完成判据 | 篡改金额/收款方、错误调用者/签名/轮次/用户与余额不足均回滚", async () => {
  const { rpc, close } = await isolatedChain();
  try {
    const [deployer, user, providerA, providerB, stranger] = [
      await rpc.getSigner(0),
      await rpc.getSigner(1),
      await rpc.getSigner(2),
      await rpc.getSigner(3),
      await rpc.getSigner(4),
    ];
    const userAddr = await user.getAddress();
    const providerAAddr = await providerA.getAddress();
    const providerBAddr = await providerB.getAddress();
    const strangerAddr = await stranger.getAddress();
    const session = Wallet.createRandom();
    const fakeSession = Wallet.createRandom();

    const token = await deploy(deployer, "core/TestToken.sol", "TestToken", [userAddr, 10_000n]);
    const vault = await deploy(deployer, "core/VaultCore.sol", "VaultCore", [
      await token.getAddress(),
      providerAAddr,
      providerBAddr,
    ]);
    const vaultAddr = await vault.getAddress();
    const { chainId } = await rpc.getNetwork();

    await (await asContract(token, user).getFunction("approve")(vaultAddr, 10_000n)).wait();
    await (await asContract(vault, user).getFunction("open")(10_000n, session.address)).wait();

    // 原票尚有差额、余额充足、调用者正确时的对照基线
    const validA = await signVoucher(session, chainId, vaultAddr, {
      user: userAddr,
      provider: providerAAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "6000",
    });

    // 1) 篡改票面金额（保留原签名和正确调用者）
    await assert.rejects(
      asContract(vault, providerA).getFunction("settle")({
        voucher: { ...validA.voucher, cumulativeAmount: "6001" },
        signature: validA.signature,
      }),
    );

    // 2) 篡改收款方（providerB 修改票面 provider 后亲自调用）
    await assert.rejects(
      asContract(vault, providerB).getFunction("settle")({
        voucher: { ...validA.voucher, provider: providerBAddr },
        signature: validA.signature,
      }),
    );

    // 3) 错误调用者（providerB 或 user 提交 providerA 的合法票）
    await assert.rejects(asContract(vault, providerB).getFunction("settle")(validA));
    await assert.rejects(asContract(vault, user).getFunction("settle")(validA));

    // 4) 错误签名者（非本轮会话密钥签名）
    const wrongSigner = await signVoucher(fakeSession, chainId, vaultAddr, validA.voucher);
    await assert.rejects(asContract(vault, providerA).getFunction("settle")(wrongSigner));

    // 5) 错误轮次
    const wrongEpoch = await signVoucher(session, chainId, vaultAddr, {
      ...validA.voucher,
      epoch: "2",
    });
    await assert.rejects(asContract(vault, providerA).getFunction("settle")(wrongEpoch));

    // 6) 错误用户
    const wrongUser = await signVoucher(session, chainId, vaultAddr, {
      ...validA.voucher,
      user: strangerAddr,
    });
    await assert.rejects(asContract(vault, providerA).getFunction("settle")(wrongUser));

    // 7) 非法票号 nonce = 0
    const zeroNonce = await signVoucher(session, chainId, vaultAddr, {
      ...validA.voucher,
      nonce: "0",
    });
    await assert.rejects(asContract(vault, providerA).getFunction("settle")(zeroNonce));

    // 以上失败后，所有余额与水位应完全不变
    assert.equal(await token.getFunction("balanceOf")(providerAAddr), 0n);
    assert.equal(await token.getFunction("balanceOf")(providerBAddr), 0n);
    assert.equal(await token.getFunction("balanceOf")(vaultAddr), 10_000n);

    // 正常兑付 6000，剩余余额 4000
    await (await asContract(vault, providerA).getFunction("settle")(validA)).wait();
    assert.equal(await token.getFunction("balanceOf")(providerAAddr), 6000n);
    assert.equal(await token.getFunction("balanceOf")(vaultAddr), 4000n);

    // 8) 余额不足：合法签名但差额 5000 > 剩余余额 4000
    const overdrawB = await signVoucher(session, chainId, vaultAddr, {
      user: userAddr,
      provider: providerBAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "5000",
    });
    await assert.rejects(asContract(vault, providerB).getFunction("settle")(overdrawB));
    assert.equal(await token.getFunction("balanceOf")(providerBAddr), 0n);
    assert.equal(await token.getFunction("balanceOf")(vaultAddr), 4000n);
    const snap = await vault.getFunction("getAccountSnapshot")(userAddr);
    assert.equal(snap.balance, 4000n);
    assert.equal(snap.settledA, 6000n);
    assert.equal(snap.settledB, 0n);
  } finally {
    await close();
  }
});

test("A 内部接口 | _typedHash、_payDelta、冻结时间边界与清退退款（含零余额）", async () => {
  const { rpc, helpers, close } = await isolatedChain();
  try {
    const [deployer, user, userZero, providerA, providerB] = [
      await rpc.getSigner(0),
      await rpc.getSigner(1),
      await rpc.getSigner(2),
      await rpc.getSigner(3),
      await rpc.getSigner(4),
    ];
    const userAddr = await user.getAddress();
    const userZeroAddr = await userZero.getAddress();
    const providerAAddr = await providerA.getAddress();
    const providerBAddr = await providerB.getAddress();
    const session = Wallet.createRandom();
    const sessionZero = Wallet.createRandom();
    const signerA = Wallet.createRandom();
    const signerB = Wallet.createRandom();

    const token = await deploy(deployer, "core/TestToken.sol", "TestToken", [userAddr, 10_000n]);
    await (await token.getFunction("mint")(userZeroAddr, 5000n)).wait();

    const harness = await deploy(deployer, "core/test/CoreHarness.sol", "CoreHarness", [
      await token.getAddress(),
      providerAAddr,
      providerBAddr,
    ]);
    const harnessAddr = await harness.getAddress();
    const { chainId } = await rpc.getNetwork();

    // 1) 验证 _typedHash 与 protocol/typed.ts Close 签名域完全一致
    const closeList: Close = {
      user: userAddr,
      epoch: "1",
      providerA: signerA.address,
      totalA: "5000",
      providerB: signerB.address,
      totalB: "1500",
    };
    const closeStructHash = keccak256(
      AbiCoder.defaultAbiCoder().encode(
        ["bytes32", "address", "uint256", "address", "uint256", "address", "uint256"],
        [
          CLOSE_TYPEHASH,
          closeList.user,
          BigInt(closeList.epoch),
          closeList.providerA,
          BigInt(closeList.totalA),
          closeList.providerB,
          BigInt(closeList.totalB),
        ],
      ),
    );
    const onchainDigest = (await harness.getFunction("exposeTypedHash")(closeStructHash)) as string;
    const expectedDigest = TypedDataEncoder.hash(
      domain({ chainId: chainId.toString(), vault: harnessAddr }),
      closeTypes,
      closeList,
    );
    assert.equal(onchainDigest, expectedDigest);

    const sigA = await signerA.signTypedData(
      domain({ chainId: chainId.toString(), vault: harnessAddr }),
      closeTypes,
      closeList,
    );
    assert.equal(getAddress(recoverAddress(onchainDigest, sigA)), getAddress(signerA.address));
    assert.equal(
      getAddress(
        verifyTypedData(
          domain({ chainId: chainId.toString(), vault: harnessAddr }),
          closeTypes,
          closeList,
          sigA,
        ),
      ),
      getAddress(signerA.address),
    );

    // 2) _payDelta 允许由非商家调用（供 B 的 cooperativeExit 复用），但仍向票面商家付款
    await (await asContract(token, user).getFunction("approve")(harnessAddr, 10_000n)).wait();
    await (await asContract(harness, user).getFunction("open")(10_000n, session.address)).wait();

    const a1000 = await signVoucher(session, chainId, harnessAddr, {
      user: userAddr,
      provider: providerAAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "1000",
    });
    await (await asContract(harness, user).getFunction("exposePayDelta")(a1000)).wait();
    assert.equal(await token.getFunction("balanceOf")(providerAAddr), 1000n);
    assert.equal(await token.getFunction("balanceOf")(harnessAddr), 9000n);

    // 3) 冻结时间边界：截止前 1 秒可兑付，截止时与截止后 1 秒拒付
    const now = await helpers.time.latest();
    const deadline = now + 86400;
    await (await harness.getFunction("exposeMarkFrozen")(userAddr, BigInt(deadline))).wait();
    // 重复冻结失败
    await assert.rejects(harness.getFunction("exposeMarkFrozen")(userAddr, BigInt(deadline + 100)));

    const a4500 = await signVoucher(session, chainId, harnessAddr, {
      user: userAddr,
      provider: providerAAddr,
      epoch: "1",
      nonce: "2",
      cumulativeAmount: "4500",
    });
    await helpers.time.setNextBlockTimestamp(deadline - 1);
    const txBefore = await asContract(harness, providerA).getFunction("settle")(a4500);
    const receiptBefore = await txBefore.wait();
    const blockBefore = await rpc.getBlock(receiptBefore!.blockNumber);
    assert.equal(blockBefore!.timestamp, deadline - 1);
    assert.equal(await token.getFunction("balanceOf")(providerAAddr), 4500n);

    // 恰在截止时：拒付
    const a5000 = await signVoucher(session, chainId, harnessAddr, {
      user: userAddr,
      provider: providerAAddr,
      epoch: "1",
      nonce: "3",
      cumulativeAmount: "5000",
    });
    await helpers.time.setNextBlockTimestamp(deadline);
    await assert.rejects(asContract(harness, providerA).getFunction("settle")(a5000));

    // 截止后 1 秒：拒付
    const b1500 = await signVoucher(session, chainId, harnessAddr, {
      user: userAddr,
      provider: providerBAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "1500",
    });
    await helpers.time.setNextBlockTimestamp(deadline + 1);
    await assert.rejects(asContract(harness, providerB).getFunction("settle")(b1500));

    // 4) _closeAndRefund：余款 5500 退回用户，余额清零，阶段变 Closed，且保留本轮已结水位
    await (await harness.getFunction("exposeCloseAndRefund")(userAddr)).wait();
    assert.equal(await token.getFunction("balanceOf")(userAddr), 5500n);
    assert.equal(await token.getFunction("balanceOf")(harnessAddr), 0n);
    const closedSnap = await harness.getFunction("getAccountSnapshot")(userAddr);
    assert.equal(closedSnap.phase, 3n); // Closed
    assert.equal(closedSnap.balance, 0n);
    assert.equal(closedSnap.settledA, 4500n);
    assert.equal(closedSnap.settledB, 0n);

    // 已清退不能继续结算或重复清退
    await assert.rejects(asContract(harness, providerA).getFunction("settle")(a5000));
    await assert.rejects(harness.getFunction("exposeCloseAndRefund")(userAddr));

    // 5) 零余额也能正常清退
    await (await asContract(token, userZero).getFunction("approve")(harnessAddr, 5000n)).wait();
    await (await asContract(harness, userZero).getFunction("open")(5000n, sessionZero.address)).wait();
    const z5000 = await signVoucher(sessionZero, chainId, harnessAddr, {
      user: userZeroAddr,
      provider: providerBAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "5000",
    });
    await (await asContract(harness, providerB).getFunction("settle")(z5000)).wait();
    assert.equal((await harness.getFunction("getAccountSnapshot")(userZeroAddr)).balance, 0n);
    await (await harness.getFunction("exposeCloseAndRefund")(userZeroAddr)).wait();
    const zeroClosed = await harness.getFunction("getAccountSnapshot")(userZeroAddr);
    assert.equal(zeroClosed.phase, 3n);
    assert.equal(zeroClosed.balance, 0n);
    assert.equal(zeroClosed.settledB, 5000n);
    assert.equal(await token.getFunction("balanceOf")(userZeroAddr), 0n);
  } finally {
    await close();
  }
});

test("A 边界用例 X6 与 X8 | 清退重开旧票旧密钥失效、多用户完全隔离", async () => {
  const { rpc, close } = await isolatedChain();
  try {
    const [deployer, user1, user2, providerA, providerB] = [
      await rpc.getSigner(0),
      await rpc.getSigner(1),
      await rpc.getSigner(2),
      await rpc.getSigner(3),
      await rpc.getSigner(4),
    ];
    const u1 = await user1.getAddress();
    const u2 = await user2.getAddress();
    const pA = await providerA.getAddress();
    const pB = await providerB.getAddress();
    const session1Epoch1 = Wallet.createRandom();
    const session1Epoch2 = Wallet.createRandom();
    const session2Epoch1 = Wallet.createRandom();

    const token = await deploy(deployer, "core/TestToken.sol", "TestToken", [u1, 10_000n]);
    await (await token.getFunction("mint")(u2, 10_000n)).wait();

    const harness = await deploy(deployer, "core/test/CoreHarness.sol", "CoreHarness", [
      await token.getAddress(),
      pA,
      pB,
    ]);
    const harnessAddr = await harness.getAddress();
    const { chainId } = await rpc.getNetwork();

    // 两名用户各自入金 10000
    await (await asContract(token, user1).getFunction("approve")(harnessAddr, 10_000n)).wait();
    await (await asContract(harness, user1).getFunction("open")(10_000n, session1Epoch1.address)).wait();
    await (await asContract(token, user2).getFunction("approve")(harnessAddr, 10_000n)).wait();
    await (await asContract(harness, user2).getFunction("open")(10_000n, session2Epoch1.address)).wait();
    assert.equal(await token.getFunction("balanceOf")(harnessAddr), 20_000n);

    // User1 第一轮签两张票：4500（已结）与 5000（未结）
    const u1e1_4500 = await signVoucher(session1Epoch1, chainId, harnessAddr, {
      user: u1,
      provider: pA,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "4500",
    });
    const u1e1_5000 = await signVoucher(session1Epoch1, chainId, harnessAddr, {
      user: u1,
      provider: pA,
      epoch: "1",
      nonce: "2",
      cumulativeAmount: "5000",
    });

    await (await asContract(harness, providerA).getFunction("settle")(u1e1_4500)).wait();
    await (await harness.getFunction("exposeCloseAndRefund")(u1)).wait();
    assert.equal(await token.getFunction("balanceOf")(u1), 5500n);

    // X8：User1 的结算和清退完全不影响 User2
    const u2SnapBefore = await harness.getFunction("getAccountSnapshot")(u2);
    assert.equal(u2SnapBefore.epoch, 1n);
    assert.equal(u2SnapBefore.phase, 1n);
    assert.equal(u2SnapBefore.balance, 10_000n);
    assert.equal(u2SnapBefore.settledA, 0n);
    assert.equal(u2SnapBefore.settledB, 0n);
    assert.equal(await token.getFunction("balanceOf")(harnessAddr), 10_000n);

    // X6：User1 补足并重开第 2 轮，更换新会话密钥
    await (await token.getFunction("mint")(u1, 4500n)).wait();
    await (await asContract(token, user1).getFunction("approve")(harnessAddr, 10_000n)).wait();
    await (await asContract(harness, user1).getFunction("open")(10_000n, session1Epoch2.address)).wait();

    const u1e2Snap = await harness.getFunction("getAccountSnapshot")(u1);
    assert.equal(u1e2Snap.epoch, 2n);
    assert.equal(getAddress(u1e2Snap.session), getAddress(session1Epoch2.address));
    assert.equal(u1e2Snap.phase, 1n);
    assert.equal(u1e2Snap.deadline, 0n);
    assert.equal(u1e2Snap.balance, 10_000n);
    assert.equal(u1e2Snap.settledA, 0n);
    assert.equal(u1e2Snap.settledB, 0n);

    // 第 1 轮未兑付的旧票失效
    await assert.rejects(asContract(harness, providerA).getFunction("settle")(u1e1_5000));

    // 用旧会话密钥签第 2 轮票失效
    const u1e2OldKey = await signVoucher(session1Epoch1, chainId, harnessAddr, {
      user: u1,
      provider: pA,
      epoch: "2",
      nonce: "1",
      cumulativeAmount: "1500",
    });
    await assert.rejects(asContract(harness, providerA).getFunction("settle")(u1e2OldKey));

    // 用新会话密钥签第 2 轮票成功
    const u1e2NewKey = await signVoucher(session1Epoch2, chainId, harnessAddr, {
      user: u1,
      provider: pA,
      epoch: "2",
      nonce: "1",
      cumulativeAmount: "1500",
    });
    await (await asContract(harness, providerA).getFunction("settle")(u1e2NewKey)).wait();
    assert.equal(await token.getFunction("balanceOf")(pA), 6000n); // 4500 + 1500

    // User2 独立结算 3000 并清退
    const u2e1_3000 = await signVoucher(session2Epoch1, chainId, harnessAddr, {
      user: u2,
      provider: pB,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "3000",
    });
    await (await asContract(harness, providerB).getFunction("settle")(u2e1_3000)).wait();
    await (await harness.getFunction("exposeCloseAndRefund")(u2)).wait();
    assert.equal(await token.getFunction("balanceOf")(pB), 3000n);
    assert.equal(await token.getFunction("balanceOf")(u2), 7000n);
    assert.equal(await token.getFunction("balanceOf")(harnessAddr), 8500n); // 仅剩 User1 第 2 轮余额
  } finally {
    await close();
  }
});

test("A 部署脚本 | deployRun 校验 runId、输出部署文件、防重复覆盖且状态准确", async () => {
  assert.throws(() => validateRunId(undefined));
  assert.throws(() => validateRunId(""));
  assert.throws(() => validateRunId("../escape"));
  assert.throws(() => validateRunId("has space"));
  assert.throws(() => validateRunId("a".repeat(65)));
  assert.equal(validateRunId("run_A-01"), "run_A-01");

  const { rpc, close } = await isolatedChain();
  const tempRuns = mkdtempSync(join(tmpdir(), "ai-api-settlement-deploy-"));
  try {
    const deployer = await rpc.getSigner(0);
    // 独立执行 npm test -- A 时仅重编 core/，不依赖可能陈旧或尚未编译的组合产物 ApiVault.json
    const vaultSource = "core/VaultCore.sol";
    const vaultName = "VaultCore";

    const res = await deployRun({
      runId: "core_unit_01",
      deployer,
      runsDir: tempRuns,
      vaultSource,
      vaultName,
    });

    const manifest = JSON.parse(readFileSync(res.deploymentPath, "utf8")) as Manifest;
    const keys = JSON.parse(readFileSync(res.keysPath, "utf8")) as LocalKeys;

    assert.equal(manifest.runId, "core_unit_01");
    assert.equal(manifest.chainId, "31337");
    assert.match(manifest.startBlock, /^[1-9][0-9]*$/);

    // 私钥与公开地址一一对应且四个身份互不相同
    assert.equal(new Wallet(keys.user).address, manifest.user);
    assert.equal(new Wallet(keys.session).address, manifest.session);
    assert.equal(new Wallet(keys.providerA).address, manifest.providerA);
    assert.equal(new Wallet(keys.providerB).address, manifest.providerB);
    assert.equal(
      new Set([manifest.user, manifest.session, manifest.providerA, manifest.providerB]).size,
      4,
    );

    // 验证链上代码、测试 ETH、代币初态及未开通快照
    assert.notEqual(await rpc.getCode(manifest.token), "0x");
    assert.notEqual(await rpc.getCode(manifest.vault), "0x");
    assert.ok((await rpc.getBalance(manifest.user)) > 0n);
    assert.ok((await rpc.getBalance(manifest.providerA)) > 0n);
    assert.ok((await rpc.getBalance(manifest.providerB)) > 0n);

    const tokenContract = new Contract(
      manifest.token,
      artifact("core/TestToken.sol", "TestToken").abi,
      rpc,
    );
    const vaultContract = new Contract(manifest.vault, artifact(vaultSource, vaultName).abi, rpc);
    assert.equal(await tokenContract.getFunction("decimals")(), 2n);
    assert.equal(await tokenContract.getFunction("balanceOf")(manifest.user), 10_000n);
    assert.equal(await tokenContract.getFunction("balanceOf")(manifest.vault), 0n);
    assert.equal(await tokenContract.getFunction("balanceOf")(manifest.providerA), 0n);
    assert.equal(await tokenContract.getFunction("balanceOf")(manifest.providerB), 0n);

    const snap = await vaultContract.getFunction("getAccountSnapshot")(manifest.user);
    assert.equal(snap.epoch, 0n);
    assert.equal(snap.phase, 0n);
    assert.equal(snap.balance, 0n);

    // 同一 runId 再次部署必须拒绝覆盖
    await assert.rejects(
      deployRun({
        runId: "core_unit_01",
        deployer,
        runsDir: tempRuns,
        vaultSource,
        vaultName,
      }),
    );
  } finally {
    rmSync(tempRuns, { recursive: true, force: true });
    await close();
  }
});
