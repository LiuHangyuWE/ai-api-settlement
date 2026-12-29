import test from "node:test";
import assert from "node:assert/strict";
import { applyRunFailure } from "../failure.ts";
import type { LabResult } from "../types.ts";

function blank(): LabResult {
  return {
    caseId: "BASIC",
    runId: "fixture",
    revision: "fixture",
    mode: "fixture",
    inputs: {},
    steps: [],
    expected: {},
    actual: null,
    passed: null,
    evidence: [],
    error: null,
  };
}

test("E 结果 fixture | 前置条件失败保持未执行语义", () => {
  const result = blank();
  applyRunFailure(result, false, new Error("缺少部署入口"));
  assert.equal(result.passed, null);
  assert.equal(result.actual, null);
  assert.equal(result.error, "缺少部署入口");
});

test("E 结果 fixture | 场景开始后失败标记为 false 并保留原因", () => {
  const result = blank();
  applyRunFailure(result, true, new Error("场景中途失败"));
  assert.equal(result.passed, false);
  assert.deepEqual(result.actual, {
    failedDuringScenario: true,
    error: "场景中途失败",
  });
  assert.equal(result.error, "场景中途失败");
});
