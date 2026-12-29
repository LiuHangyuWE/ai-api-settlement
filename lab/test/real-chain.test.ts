import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Wallet } from "ethers";
import type { Manifest } from "../../protocol/v1.ts";
import { closeTypes, domain } from "../../protocol/typed.ts";
import { deployRun } from "../../chain/core/deploy.ts";
import { isolatedChain } from "../../testing/evm.ts";
import { RealChainOps } from "../real-chain.ts";
import type { LocalKeys } from "../real-chain.ts";

let build: Promise<void> | null = null;

function ensureBuild(): Promise<void> {
  build ??= new Promise<void>((resolve, reject) => {
    const result = spawnSync(process.execPath, ["tools/compile.mjs"], {
      cwd: process.cwd(),
      stdio: "inherit",
    });
    if (result.status !== 0) {
      reject(new Error("编译合约失败"));
      return;
    }
    resolve();
  });
  return build;
}

test("E 进程内链 | RealChainOps 时间边界与损坏签名核验", async () => {
  await ensureBuild();
  const runsDir = mkdtempSync(join(process.cwd(), "lab", ".tmp-real-"));
  const chain = await isolatedChain();
  try {
    const deployer = await chain.rpc.getSigner(0);
    const deployed = await deployRun({
      runId: "real-chain",
      deployer,
      runsDir,
      expectedChainId: 31337n,
    });
    const keys = JSON.parse(readFileSync(deployed.keysPath, "utf8")) as LocalKeys;
    const ops = new RealChainOps({
      cwd: process.cwd(),
      provider: chain.rpc,
      manifest: deployed.manifest,
      keys,
    });
    await ops.approveAndOpen("10000");
    const opened = await ops.snapshot(deployed.manifest.user);
    assert.equal(opened.phase, "ACTIVE");
    assert.equal(opened.balance, "10000");

    const freeze = await ops.freeze();
    const frozen = await ops.snapshot(deployed.manifest.user);
    assert.equal(frozen.phase, "FROZEN");
    assert.equal(
      (BigInt(frozen.deadline) - BigInt(freeze.blockTimestamp)).toString(),
      "86400",
    );
    await assert.rejects(ops.withdraw());
    await ops.advanceTo(frozen.deadline);
    const withdraw = await ops.withdraw();
    assert.equal(withdraw.status, "success");
    const closed = await ops.snapshot(deployed.manifest.user);
    assert.equal(closed.phase, "CLOSED");
    assert.equal(closed.balance, "0");
    assert.equal(await ops.tokenBalance(deployed.manifest.user), "10000");

    const list = {
      user: deployed.manifest.user,
      epoch: "1",
      providerA: deployed.manifest.providerA,
      totalA: "0",
      providerB: deployed.manifest.providerB,
      totalB: "0",
    };
    const sigA = await new Wallet(keys.providerA).signTypedData(
      domain(deployed.manifest), closeTypes, list,
    );
    const sigB = await new Wallet(keys.providerB).signTypedData(
      domain(deployed.manifest), closeTypes, list,
    );
    assert.deepEqual(await ops.verifyClose(list, sigA, sigB), {
      sigAValid: true,
      sigBValid: true,
      sameDigest: true,
    });
    assert.deepEqual(await ops.verifyClose(list, "0x1234", sigB), {
      sigAValid: false,
      sigBValid: true,
      sameDigest: false,
    });
    assert.deepEqual(await ops.verifyClose(list, sigB, sigA), {
      sigAValid: false,
      sigBValid: false,
      sameDigest: false,
    });
    assert.equal((deployed.manifest as Manifest).chainId, "31337");
  } finally {
    await chain.close();
    rmSync(runsDir, { recursive: true, force: true });
  }
});
