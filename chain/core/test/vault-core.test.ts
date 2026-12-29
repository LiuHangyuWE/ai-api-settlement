import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AbiCoder,
  Contract,
  Interface,
  Signature,
  TypedDataEncoder,
  Wallet,
  ZeroAddress,
  getAddress,
  keccak256,
  recoverAddress,
  toBeHex,
  toUtf8Bytes,
  verifyTypedData,
} from "ethers";
import type { Signer } from "ethers";
import { artifact, deploy, isolatedChain } from "../../../testing/evm.ts";
import { closeTypes, domain, voucherTypes } from "../../../protocol/typed.ts";
import type { Close, Manifest, SignedVoucher, Voucher } from "../../../protocol/v1.ts";
import { deployRun, isMainModule, probeRpcChainId, validateRunId } from "../deploy.ts";
import type { LocalKeys } from "../deploy.ts";

const CLOSE_TYPEHASH = keccak256(
  toUtf8Bytes(
    "Close(address user,uint256 epoch,address providerA,uint256 totalA,address providerB,uint256 totalB)",
  ),
);
const SECP256K1_N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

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

function extractRevertData(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const obj = err as Record<string, unknown>;
  if (typeof obj.data === "string" && obj.data.startsWith("0x") && obj.data.length >= 10) {
    return obj.data;
  }
  const nested = [obj.error, obj.info, (obj.info as Record<string, unknown> | undefined)?.error];
  for (const candidate of nested) {
    const found = extractRevertData(candidate);
    if (found) return found;
  }
  return null;
}

async function assertCustomError(
  promise: Promise<unknown>,
  iface: Interface,
  expectedErrorName: string,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `期望回滚自定义错误 ${expectedErrorName}，但交易意外成功`);
  const data = extractRevertData(caught);
  assert.ok(
    data,
    `期望包含 revert data 以校验 ${expectedErrorName}，实际错误：${String(caught)}`,
  );
  const parsed = iface.parseError(data);
  assert.ok(
    parsed,
    `无法用合约 ABI 解析错误数据 ${data}（期望 ${expectedErrorName}）`,
  );
  assert.equal(parsed.name, expectedErrorName);
}

async function getUnusedLocalPort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => rejectPort(new Error("无法获取临时端口")));
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr) rejectPort(closeErr);
        else resolvePort(port);
      });
    });
  });
}

test("A 业务自测 | TestToken 标准 ERC-20、VaultCore 构造校验与商家顺序保持", async () => {
  const { rpc, close } = await isolatedChain();
  try {
    const [deployer, user, other] = [
      await rpc.getSigner(0),
      await rpc.getSigner(1),
      await rpc.getSigner(2),
    ];
    const userAddr = await user.getAddress();
    const otherAddr = await other.getAddress();
    const tokenIface = new Interface(artifact("core/TestToken.sol", "TestToken").abi);
    const vaultIface = new Interface(artifact("core/VaultCore.sol", "VaultCore").abi);

    // 零地址带初始供应量构造应失败
    await assertCustomError(
      deploy(deployer, "core/TestToken.sol", "TestToken", [ZeroAddress, 10_000n]),
      tokenIface,
      "ZeroRecipient",
    );

    const token = await deploy(deployer, "core/TestToken.sol", "TestToken", [userAddr, 10_000n]);
    assert.equal(await token.getFunction("name")(), "AI API Settlement Test Token");
    assert.equal(await token.getFunction("symbol")(), "ASET");
    assert.equal(await token.getFunction("decimals")(), 2n);
    assert.equal(await token.getFunction("totalSupply")(), 10_000n);
    assert.equal(await token.getFunction("balanceOf")(userAddr), 10_000n);

    // 标准 ERC-20 transfer / approve / allowance / transferFrom
    await (await asContract(token, user).getFunction("transfer")(otherAddr, 500n)).wait();
    assert.equal(await token.getFunction("balanceOf")(otherAddr), 500n);
    await (await asContract(token, other).getFunction("approve")(userAddr, 500n)).wait();
    assert.equal(await token.getFunction("allowance")(otherAddr, userAddr), 500n);
    await (await asContract(token, user).getFunction("transferFrom")(otherAddr, userAddr, 500n)).wait();
    assert.equal(await token.getFunction("balanceOf")(userAddr), 10_000n);
    assert.equal(await token.getFunction("balanceOf")(otherAddr), 0n);

    // 非 minter 不能铸币，不能向零地址铸币
    await assertCustomError(
      asContract(token, other).getFunction("mint")(otherAddr, 100n),
      tokenIface,
      "UnauthorizedMinter",
    );
    await assertCustomError(
      token.getFunction("mint")(ZeroAddress, 100n),
      tokenIface,
      "ZeroRecipient",
    );

    const tokenAddr = await token.getAddress();
    const w1 = Wallet.createRandom().address;
    const w2 = Wallet.createRandom().address;
    // 故意按地址数值降序作为 providerA, providerB，验证按部署顺序而非排序存储
    const [providerA, providerB] = BigInt(w1) > BigInt(w2) ? [w1, w2] : [w2, w1];

    await assertCustomError(
      deploy(deployer, "core/VaultCore.sol", "VaultCore", [ZeroAddress, providerA, providerB]),
      vaultIface,
      "CoreInvalidToken",
    );
    await assertCustomError(
      deploy(deployer, "core/VaultCore.sol", "VaultCore", [tokenAddr, ZeroAddress, providerB]),
      vaultIface,
      "CoreInvalidProvider",
    );
    await assertCustomError(
      deploy(deployer, "core/VaultCore.sol", "VaultCore", [tokenAddr, providerA, ZeroAddress]),
      vaultIface,
      "CoreInvalidProvider",
    );
    await assertCustomError(
      deploy(deployer, "core/VaultCore.sol", "VaultCore", [tokenAddr, providerA, providerA]),
      vaultIface,
      "CoreDuplicateProvider",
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

    // 未授权、金额 0、会话 0 地址均应按准确错误拒绝
    await assertCustomError(
      asContract(vault, user).getFunction("open")(10_000n, session.address),
      token.interface,
      "ERC20InsufficientAllowance",
    );
    await (await asContract(token, user).getFunction("approve")(vaultAddr, 10_000n)).wait();
    await assertCustomError(
      asContract(vault, user).getFunction("open")(0n, session.address),
      vault.interface,
      "CoreInvalidAmount",
    );
    await assertCustomError(
      asContract(vault, user).getFunction("open")(10_000n, ZeroAddress),
      vault.interface,
      "CoreInvalidSession",
    );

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
    await assertCustomError(
      asContract(vault, user).getFunction("open")(10_000n, session.address),
      vault.interface,
      "CoreInvalidPhase",
    );
  } finally {
    await close();
  }
});

test("A 完成判据与 S3 链上主流程 | 暂停出块待确认、顺序差额结算 4500/5000、旧票拒付及跳号 nonce=1000", async () => {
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

    // S3 链上流程：广播 4500 前暂停自动出块，核实回执为空期间再签 5000，再依次确认
    await rpc.send("evm_setAutomine", [false]);
    try {
      const tx4500 = await asContract(vault, providerA).getFunction("settle")(t4500);
      assert.equal(await rpc.getTransactionReceipt(tx4500.hash), null);

      // 首笔尚未出块：链上余额仍 10000、已结水位仍 0
      const pendingSnap = await vault.getFunction("getAccountSnapshot")(userAddr);
      assert.equal(pendingSnap.balance, 10_000n);
      assert.equal(pendingSnap.settledA, 0n);

      // 在首笔确认前，继续签发新累计额 5000 的支票
      const t5000 = await signVoucher(session, chainId, vaultAddr, {
        user: userAddr,
        provider: providerAAddr,
        epoch: "1",
        nonce: "2",
        cumulativeAmount: "5000",
      });

      // 出块确认 4500 -> 商家实收 4500、余额 5500、水位 4500
      await rpc.send("evm_mine", []);
      const r4500 = await rpc.getTransactionReceipt(tx4500.hash);
      assert.ok(r4500 && r4500.status === 1);
      assert.equal(await token.getFunction("balanceOf")(providerAAddr), 4500n);
      assert.equal(await token.getFunction("balanceOf")(vaultAddr), 5500n);
      let snap = await vault.getFunction("getAccountSnapshot")(userAddr);
      assert.equal(snap.balance, 5500n);
      assert.equal(snap.settledA, 4500n);
      assert.equal(snap.settledB, 0n);

      // 广播并确认 5000 -> 差额实收 500、总收 5000、余额 5000、水位 5000
      const tx5000 = await asContract(vault, providerA).getFunction("settle")(t5000);
      await rpc.send("evm_mine", []);
      const r5000 = await rpc.getTransactionReceipt(tx5000.hash);
      assert.ok(r5000 && r5000.status === 1);
      assert.equal(await token.getFunction("balanceOf")(providerAAddr), 5000n);
      assert.equal(await token.getFunction("balanceOf")(vaultAddr), 5000n);
      snap = await vault.getFunction("getAccountSnapshot")(userAddr);
      assert.equal(snap.balance, 5000n);
      assert.equal(snap.settledA, 5000n);

      // 恢复自动出块后再验证旧票/同额票拒付及跳号
      await rpc.send("evm_setAutomine", [true]);

      // 第 3 笔：重交旧票 4500 -> CoreStaleVoucher，余额和水位不变
      await assertCustomError(
        asContract(vault, providerA).getFunction("settle")(t4500),
        vault.interface,
        "CoreStaleVoucher",
      );
      // 第 4 笔：重交同额票 5000 -> CoreStaleVoucher，余额和水位不变
      await assertCustomError(
        asContract(vault, providerA).getFunction("settle")(t5000),
        vault.interface,
        "CoreStaleVoucher",
      );
      assert.equal(await token.getFunction("balanceOf")(providerAAddr), 5000n);
      snap = await vault.getFunction("getAccountSnapshot")(userAddr);
      assert.equal(snap.balance, 5000n);
      assert.equal(snap.settledA, 5000n);
    } finally {
      await rpc.send("evm_setAutomine", [true]);
    }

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
    const finalSnap = await vault.getFunction("getAccountSnapshot")(userAddr);
    assert.equal(finalSnap.balance, 0n);
    assert.equal(finalSnap.settledA, 5000n);
    assert.equal(finalSnap.settledB, 5000n);
  } finally {
    await close();
  }
});

test("A 安全与篡改校验 | 篡改票面、错调用者/签名/轮次/用户、畸形与高-s 签名、跨部署重放与余额不足", async () => {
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

    const token = await deploy(deployer, "core/TestToken.sol", "TestToken", [userAddr, 20_000n]);
    const vault = await deploy(deployer, "core/VaultCore.sol", "VaultCore", [
      await token.getAddress(),
      providerAAddr,
      providerBAddr,
    ]);
    const vault2 = await deploy(deployer, "core/VaultCore.sol", "VaultCore", [
      await token.getAddress(),
      providerAAddr,
      providerBAddr,
    ]);
    const vaultAddr = await vault.getAddress();
    const vault2Addr = await vault2.getAddress();
    const { chainId } = await rpc.getNetwork();

    await (await asContract(token, user).getFunction("approve")(vaultAddr, 10_000n)).wait();
    await (await asContract(vault, user).getFunction("open")(10_000n, session.address)).wait();
    await (await asContract(token, user).getFunction("approve")(vault2Addr, 10_000n)).wait();
    await (await asContract(vault2, user).getFunction("open")(10_000n, session.address)).wait();

    // 原票尚有差额、余额充足、调用者正确时的对照基线
    const validA = await signVoucher(session, chainId, vaultAddr, {
      user: userAddr,
      provider: providerAAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "6000",
    });

    // 1) 篡改票面金额（保留原签名和正确调用者）
    await assertCustomError(
      asContract(vault, providerA).getFunction("settle")({
        voucher: { ...validA.voucher, cumulativeAmount: "6001" },
        signature: validA.signature,
      }),
      vault.interface,
      "CoreInvalidSignature",
    );

    // 2) 篡改收款方（providerB 修改票面 provider 后亲自调用）
    await assertCustomError(
      asContract(vault, providerB).getFunction("settle")({
        voucher: { ...validA.voucher, provider: providerBAddr },
        signature: validA.signature,
      }),
      vault.interface,
      "CoreInvalidSignature",
    );

    // 3) 错误调用者（providerB 或 user 提交 providerA 的合法票）
    await assertCustomError(
      asContract(vault, providerB).getFunction("settle")(validA),
      vault.interface,
      "CoreUnauthorizedCaller",
    );
    await assertCustomError(
      asContract(vault, user).getFunction("settle")(validA),
      vault.interface,
      "CoreUnauthorizedCaller",
    );

    // 4) 错误签名者（非本轮会话密钥签名）
    const wrongSigner = await signVoucher(fakeSession, chainId, vaultAddr, validA.voucher);
    await assertCustomError(
      asContract(vault, providerA).getFunction("settle")(wrongSigner),
      vault.interface,
      "CoreInvalidSignature",
    );

    // 5) 畸形签名（空、截断、超长）与可延展高-s 签名均返回 CoreInvalidSignature
    for (const badSig of ["0x", "0x1234", `${validA.signature}00`]) {
      await assertCustomError(
        asContract(vault, providerA).getFunction("settle")({
          voucher: validA.voucher,
          signature: badSig,
        }),
        vault.interface,
        "CoreInvalidSignature",
      );
    }
    const parsedSig = Signature.from(validA.signature);
    const highS = toBeHex(SECP256K1_N - BigInt(parsedSig.s), 32);
    const flippedV = parsedSig.v === 27 ? "1c" : "1b";
    const malleableSig = `${parsedSig.r}${highS.slice(2)}${flippedV}`;
    await assertCustomError(
      asContract(vault, providerA).getFunction("settle")({
        voucher: validA.voucher,
        signature: malleableSig,
      }),
      vault.interface,
      "CoreInvalidSignature",
    );

    // 6) 跨合约部署重放：为 vault 签的合法票在 vault2 上被 EIP-712 域拦截
    await assertCustomError(
      asContract(vault2, providerA).getFunction("settle")(validA),
      vault2.interface,
      "CoreInvalidSignature",
    );

    // 7) 错误轮次
    const wrongEpoch = await signVoucher(session, chainId, vaultAddr, {
      ...validA.voucher,
      epoch: "2",
    });
    await assertCustomError(
      asContract(vault, providerA).getFunction("settle")(wrongEpoch),
      vault.interface,
      "CoreInvalidEpoch",
    );

    // 8) 错误用户（未开通账户 -> CoreInvalidPhase）
    const wrongUser = await signVoucher(session, chainId, vaultAddr, {
      ...validA.voucher,
      user: strangerAddr,
    });
    await assertCustomError(
      asContract(vault, providerA).getFunction("settle")(wrongUser),
      vault.interface,
      "CoreInvalidPhase",
    );

    // 9) 非法票号 nonce = 0
    const zeroNonce = await signVoucher(session, chainId, vaultAddr, {
      ...validA.voucher,
      nonce: "0",
    });
    await assertCustomError(
      asContract(vault, providerA).getFunction("settle")(zeroNonce),
      vault.interface,
      "CoreInvalidNonce",
    );

    // 10) 非注册商家作为 provider 调用
    const strangerProviderTicket = await signVoucher(session, chainId, vaultAddr, {
      ...validA.voucher,
      provider: strangerAddr,
    });
    await assertCustomError(
      asContract(vault, stranger).getFunction("settle")(strangerProviderTicket),
      vault.interface,
      "CoreInvalidProvider",
    );

    // 以上失败后，所有余额与水位应完全不变
    assert.equal(await token.getFunction("balanceOf")(providerAAddr), 0n);
    assert.equal(await token.getFunction("balanceOf")(providerBAddr), 0n);
    assert.equal(await token.getFunction("balanceOf")(vaultAddr), 10_000n);
    assert.equal(await token.getFunction("balanceOf")(vault2Addr), 10_000n);

    // 正常兑付 6000，剩余余额 4000
    await (await asContract(vault, providerA).getFunction("settle")(validA)).wait();
    assert.equal(await token.getFunction("balanceOf")(providerAAddr), 6000n);
    assert.equal(await token.getFunction("balanceOf")(vaultAddr), 4000n);

    // 11) 余额不足：合法签名但差额 5000 > 剩余余额 4000
    const overdrawB = await signVoucher(session, chainId, vaultAddr, {
      user: userAddr,
      provider: providerBAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "5000",
    });
    await assertCustomError(
      asContract(vault, providerB).getFunction("settle")(overdrawB),
      vault.interface,
      "CoreInsufficientBalance",
    );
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

test("A 内部接口 | _typedHash、_payDelta 返回值与原子回滚、冻结时间边界与清退退款（含零余额）", async () => {
  const { rpc, helpers, close } = await isolatedChain();
  try {
    const [deployer, user, userZero, userAtomic, providerA, providerB] = [
      await rpc.getSigner(0),
      await rpc.getSigner(1),
      await rpc.getSigner(2),
      await rpc.getSigner(3),
      await rpc.getSigner(4),
      await rpc.getSigner(5),
    ];
    const userAddr = await user.getAddress();
    const userZeroAddr = await userZero.getAddress();
    const userAtomicAddr = await userAtomic.getAddress();
    const providerAAddr = await providerA.getAddress();
    const providerBAddr = await providerB.getAddress();
    const session = Wallet.createRandom();
    const sessionZero = Wallet.createRandom();
    const sessionAtomic = Wallet.createRandom();
    const signerA = Wallet.createRandom();
    const signerB = Wallet.createRandom();

    const token = await deploy(deployer, "core/TestToken.sol", "TestToken", [userAddr, 10_000n]);
    await (await token.getFunction("mint")(userZeroAddr, 5000n)).wait();
    await (await token.getFunction("mint")(userAtomicAddr, 10_000n)).wait();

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

    // 2) _payDelta 允许由非商家调用（供 B 的 cooperativeExit 复用），验证返回 delta 且向票面商家付款
    await (await asContract(token, user).getFunction("approve")(harnessAddr, 10_000n)).wait();
    await (await asContract(harness, user).getFunction("open")(10_000n, session.address)).wait();

    const a1000 = await signVoucher(session, chainId, harnessAddr, {
      user: userAddr,
      provider: providerAAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "1000",
    });
    assert.equal(
      await asContract(harness, user).getFunction("exposePayDelta").staticCall(a1000),
      1000n,
    );
    await (await asContract(harness, user).getFunction("exposePayDelta")(a1000)).wait();
    assert.equal(await token.getFunction("balanceOf")(providerAAddr), 1000n);
    assert.equal(await token.getFunction("balanceOf")(harnessAddr), 9000n);

    // 3) 冻结时间边界：截止前 1 秒可兑付、提前清退拒付、截止时与截止后 1 秒拒付（含 _payDelta 内部兜底）
    const now = await helpers.time.latest();
    const deadline = now + 86400;
    await assertCustomError(
      harness.getFunction("exposeMarkFrozen")(userAddr, BigInt(now)),
      harness.interface,
      "CoreInvalidDeadline",
    );
    await (await harness.getFunction("exposeMarkFrozen")(userAddr, BigInt(deadline))).wait();
    // 重复冻结失败
    await assertCustomError(
      harness.getFunction("exposeMarkFrozen")(userAddr, BigInt(deadline + 100)),
      harness.interface,
      "CoreInvalidPhase",
    );

    // 冻结未到期前调用 _closeAndRefund -> CoreDeadlineNotReached
    await assertCustomError(
      harness.getFunction("exposeCloseAndRefund")(userAddr),
      harness.interface,
      "CoreDeadlineNotReached",
    );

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

    // 恰在截止时：settle 与内部 _payDelta 均报 CoreDeadlinePassed
    const a5000 = await signVoucher(session, chainId, harnessAddr, {
      user: userAddr,
      provider: providerAAddr,
      epoch: "1",
      nonce: "3",
      cumulativeAmount: "5000",
    });
    await helpers.time.setNextBlockTimestamp(deadline);
    await assertCustomError(
      asContract(harness, providerA).getFunction("settle")(a5000),
      harness.interface,
      "CoreDeadlinePassed",
    );
    await helpers.time.setNextBlockTimestamp(deadline);
    await assertCustomError(
      asContract(harness, user).getFunction("exposePayDelta")(a5000),
      harness.interface,
      "CoreDeadlinePassed",
    );

    // 截止后 1 秒：拒付
    const b1500 = await signVoucher(session, chainId, harnessAddr, {
      user: userAddr,
      provider: providerBAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "1500",
    });
    await helpers.time.setNextBlockTimestamp(deadline + 1);
    await assertCustomError(
      asContract(harness, providerB).getFunction("settle")(b1500),
      harness.interface,
      "CoreDeadlinePassed",
    );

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
    await assertCustomError(
      asContract(harness, providerA).getFunction("settle")(a5000),
      harness.interface,
      "CoreInvalidPhase",
    );
    await assertCustomError(
      harness.getFunction("exposeCloseAndRefund")(userAddr),
      harness.interface,
      "CoreInvalidPhase",
    );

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

    // 6) 模拟 B 的协同清退原子回滚（X4）：单笔交易连续支付两家，第二次失败时第一笔 ERC-20 转账全部回滚
    await (await asContract(token, userAtomic).getFunction("approve")(harnessAddr, 10_000n)).wait();
    await (
      await asContract(harness, userAtomic).getFunction("open")(10_000n, sessionAtomic.address)
    ).wait();

    const pABefore = await token.getFunction("balanceOf")(providerAAddr);
    const pBBefore = await token.getFunction("balanceOf")(providerBAddr);

    const atomicA6000 = await signVoucher(sessionAtomic, chainId, harnessAddr, {
      user: userAtomicAddr,
      provider: providerAAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "6000",
    });
    const atomicB5000 = await signVoucher(sessionAtomic, chainId, harnessAddr, {
      user: userAtomicAddr,
      provider: providerBAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "5000",
    });

    // 第二笔余额不足 -> 整笔回滚
    await assertCustomError(
      asContract(harness, userAtomic).getFunction("exposePayTwoAndClose")(
        atomicA6000,
        atomicB5000,
        userAtomicAddr,
      ),
      harness.interface,
      "CoreInsufficientBalance",
    );
    // 第二笔签名被篡改 -> 整笔回滚
    await assertCustomError(
      asContract(harness, userAtomic).getFunction("exposePayTwoAndClose")(
        atomicA6000,
        { voucher: { ...atomicB5000.voucher, cumulativeAmount: "1500" }, signature: atomicB5000.signature },
        userAtomicAddr,
      ),
      harness.interface,
      "CoreInvalidSignature",
    );

    assert.equal(await token.getFunction("balanceOf")(providerAAddr), pABefore);
    assert.equal(await token.getFunction("balanceOf")(providerBAddr), pBBefore);
    assert.equal(await token.getFunction("balanceOf")(harnessAddr), 10_000n);
    const rolledBackSnap = await harness.getFunction("getAccountSnapshot")(userAtomicAddr);
    assert.equal(rolledBackSnap.phase, 1n);
    assert.equal(rolledBackSnap.balance, 10_000n);
    assert.equal(rolledBackSnap.settledA, 0n);
    assert.equal(rolledBackSnap.settledB, 0n);

    // 正常两家尾款 + 退款（5000 + 1500 + 3500 = 10000）
    const atomicA5000 = await signVoucher(sessionAtomic, chainId, harnessAddr, {
      user: userAtomicAddr,
      provider: providerAAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "5000",
    });
    const atomicB1500 = await signVoucher(sessionAtomic, chainId, harnessAddr, {
      user: userAtomicAddr,
      provider: providerBAddr,
      epoch: "1",
      nonce: "1",
      cumulativeAmount: "1500",
    });
    const [d1, d2] = (await asContract(harness, userAtomic)
      .getFunction("exposePayTwoAndClose")
      .staticCall(atomicA5000, atomicB1500, userAtomicAddr)) as [bigint, bigint];
    assert.equal(d1, 5000n);
    assert.equal(d2, 1500n);

    await (
      await asContract(harness, userAtomic).getFunction("exposePayTwoAndClose")(
        atomicA5000,
        atomicB1500,
        userAtomicAddr,
      )
    ).wait();
    assert.equal(await token.getFunction("balanceOf")(providerAAddr), pABefore + 5000n);
    assert.equal(await token.getFunction("balanceOf")(providerBAddr), pBBefore + 1500n);
    assert.equal(await token.getFunction("balanceOf")(userAtomicAddr), 3500n);
    assert.equal(await token.getFunction("balanceOf")(harnessAddr), 0n);
    const atomicClosed = await harness.getFunction("getAccountSnapshot")(userAtomicAddr);
    assert.equal(atomicClosed.phase, 3n);
    assert.equal(atomicClosed.balance, 0n);
    assert.equal(atomicClosed.settledA, 5000n);
    assert.equal(atomicClosed.settledB, 1500n);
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
    await assertCustomError(
      asContract(harness, providerA).getFunction("settle")(u1e1_5000),
      harness.interface,
      "CoreInvalidEpoch",
    );

    // 用旧会话密钥签第 2 轮票失效
    const u1e2OldKey = await signVoucher(session1Epoch1, chainId, harnessAddr, {
      user: u1,
      provider: pA,
      epoch: "2",
      nonce: "1",
      cumulativeAmount: "1500",
    });
    await assertCustomError(
      asContract(harness, providerA).getFunction("settle")(u1e2OldKey),
      harness.interface,
      "CoreInvalidSignature",
    );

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

test("A 部署脚本 | runId 校验、入口判断、RPC 快速失败、部署落盘、异常回滚与防重复覆盖", async () => {
  // runId 边界与非法字符校验
  assert.throws(() => validateRunId(undefined));
  assert.throws(() => validateRunId(""));
  assert.throws(() => validateRunId("../escape"));
  assert.throws(() => validateRunId("has space"));
  assert.throws(() => validateRunId("a".repeat(65)));
  assert.equal(validateRunId("a"), "a");
  assert.equal(validateRunId("a".repeat(64)), "a".repeat(64));
  assert.equal(validateRunId("run_A-01"), "run_A-01");

  // Windows 盘符大小写无关的入口判断
  const deployFilePath = join(process.cwd(), "chain", "core", "deploy.ts");
  const deployFileUrl = pathToFileURL(deployFilePath).href;
  assert.equal(isMainModule(deployFileUrl, deployFilePath), true);
  assert.equal(isMainModule(deployFileUrl, deployFilePath.toLowerCase(), "win32"), true);
  assert.equal(isMainModule(deployFileUrl, deployFilePath.toUpperCase(), "win32"), true);
  assert.equal(isMainModule(deployFileUrl, undefined), false);
  assert.equal(isMainModule(deployFileUrl, join(process.cwd(), "package.json")), false);

  // 本地链不可达时 probeRpcChainId 须快速失败而非无限挂起
  const closedPort = await getUnusedLocalPort();
  const startedAt = Date.now();
  await assert.rejects(
    probeRpcChainId(`http://127.0.0.1:${closedPort}`, 2000),
    /无法连接本地链/,
  );
  assert.ok(Date.now() - startedAt < 4000);

  const { rpc, close } = await isolatedChain();
  const tempRuns = mkdtempSync(join(tmpdir(), "ai-api-settlement-deploy-"));
  try {
    const deployer = await rpc.getSigner(0);
    // 独立执行 npm test -- A 时仅重编 core/，不依赖可能陈旧或尚未编译的组合产物 ApiVault.json
    const vaultSource = "core/VaultCore.sol";
    const vaultName = "VaultCore";

    // 错误 chainId 与缺失产物均不残留运行目录
    await assert.rejects(
      deployRun({
        runId: "wrong_chain_01",
        deployer,
        runsDir: tempRuns,
        vaultSource,
        vaultName,
        expectedChainId: 1n,
      }),
      /链 ID 不匹配/,
    );
    assert.equal(existsSync(join(tempRuns, "wrong_chain_01")), false);

    await assert.rejects(
      deployRun({
        runId: "missing_artifact_01",
        deployer,
        runsDir: tempRuns,
        buildDir: join(tempRuns, "nonexistent-build"),
        vaultSource,
        vaultName,
      }),
      /缺少合约编译产物/,
    );
    assert.equal(existsSync(join(tempRuns, "missing_artifact_01")), false);

    // 正常部署
    const res = await deployRun({
      runId: "core_unit_01",
      deployer,
      runsDir: tempRuns,
      vaultSource,
      vaultName,
    });

    const manifestRawBefore = readFileSync(res.deploymentPath, "utf8");
    const keysRawBefore = readFileSync(res.keysPath, "utf8");
    const manifest = JSON.parse(manifestRawBefore) as Manifest;
    const keys = JSON.parse(keysRawBefore) as LocalKeys;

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

    // 同一 runId 再次部署必须拒绝覆盖，且既有文件内容不被修改
    await assert.rejects(
      deployRun({
        runId: "core_unit_01",
        deployer,
        runsDir: tempRuns,
        vaultSource,
        vaultName,
      }),
      /运行目录已存在/,
    );
    assert.equal(readFileSync(res.deploymentPath, "utf8"), manifestRawBefore);
    assert.equal(readFileSync(res.keysPath, "utf8"), keysRawBefore);
  } finally {
    rmSync(tempRuns, { recursive: true, force: true });
    await close();
  }
});
