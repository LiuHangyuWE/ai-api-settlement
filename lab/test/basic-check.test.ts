import test from "node:test";
import assert from "node:assert/strict";
import { checkBasic } from "../check-basic.ts";
import { expectedFor } from "../expected.ts";

test("E BASIC fixture | 正确实收额检查通过", () => {
  const result = checkBasic(expectedFor("BASIC"));
  assert.equal(result.passed, true);
  assert.deepEqual(result.mismatches, []);
});

test("E BASIC fixture | 实收额少一个最小单位时失败并指出字段", () => {
  const actual = expectedFor("BASIC");
  actual.providerAReceived = "4499";
  const result = checkBasic(actual);
  assert.equal(result.passed, false);
  assert.ok(result.mismatches.some(item => item.path === "providerAReceived"));
  assert.deepEqual(result.mismatches[0], {
    path: "providerAReceived",
    expected: "4500",
    actual: "4499",
  });
});
