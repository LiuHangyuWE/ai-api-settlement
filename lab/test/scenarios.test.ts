import test from "node:test";
import assert from "node:assert/strict";
import { CASE_IDS } from "../ids.ts";
import { expectedFor } from "../expected.ts";
import { scenarios } from "../scenarios.ts";
import { compareExpected } from "../verify.ts";
import { fixtureDeps, FakeWorld } from "./support.ts";

for (const caseId of CASE_IDS) {
  test("E 场景 fixture | " + caseId + " 编排与断言", async () => {
    const { world, deps, evidenceFiles } = fixtureDeps();
    const observation = await scenarios[caseId](deps);
    const mismatches = compareExpected(expectedFor(caseId), observation.actual);
    assert.deepEqual(
      mismatches,
      [],
      caseId + " 预期不符：" + JSON.stringify(mismatches),
    );
    assert.equal(world.manifest.runId, "fixture-e");
    assert.equal(deps.mode, "fixture");
    assert.ok(deps.steps.length > 0, "应记录步骤");
    assert.ok(observation.evidence.length > 0, "应产出证据文件名");
    assert.ok(evidenceFiles.length > 0, "证据应写入注入的接收器");
    assert.ok(observation.evidence.includes("s4-prep.json") || caseId !== "S4A" && caseId !== "S4B");
  });
}

test("E 场景 fixture | 旧回执、缺失证据和伪报可接额度都不能通过", () => {
  const oldReceipt = expectedFor("S3");
  oldReceipt.pendingReceiptIsNull = false;
  oldReceipt.pendingTransaction = false;
  const oldMismatches = compareExpected(expectedFor("S3"), oldReceipt);
  assert.ok(oldMismatches.some(item => item.path === "pendingReceiptIsNull"));
  assert.ok(oldMismatches.some(item => item.path === "pendingTransaction"));

  const missing = expectedFor("BASIC");
  delete missing.providerAReceived;
  const missingMismatches = compareExpected(expectedFor("BASIC"), missing);
  assert.ok(missingMismatches.some(item => item.path === "providerAReceived"));

  const unreachable = expectedFor("S4B");
  (unreachable.gatewayOffline as Record<string, unknown>).reachable = true;
  (unreachable.gatewayOffline as Record<string, unknown>).available = "0";
  const offlineMismatches = compareExpected(expectedFor("S4B"), unreachable);
  assert.ok(offlineMismatches.some(item => item.path === "gatewayOffline.reachable"));
  assert.ok(offlineMismatches.some(item => item.path === "gatewayOffline.available"));
});

test("E 场景 fixture | 网关未被真正停掉时 S4B 判失败", async () => {
  const world = new FakeWorld();
  world.gatewayControl.stop = async () => {};
  const { deps } = fixtureDeps(world);
  await assert.rejects(scenarios.S4B(deps), /仍可连接/);
});
