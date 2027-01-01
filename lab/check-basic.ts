import { expectedFor } from "./expected.ts";
import type { Mismatch } from "./verify.ts";
import { compareExpected } from "./verify.ts";

// BASIC 的可替换输入检查：换成错误实收额时应失败并指出具体字段。
export function checkBasic(actual: Record<string, unknown>): {
  passed: boolean;
  mismatches: Mismatch[];
} {
  const mismatches = compareExpected(expectedFor("BASIC"), actual);
  return { passed: mismatches.length === 0, mismatches };
}
