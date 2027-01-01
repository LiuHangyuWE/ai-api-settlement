import type { LabResult } from "./types.ts";
import { messageOf } from "./verify.ts";

// 场景开始前后的失败语义不同：前置条件缺失保持 null，场景运行中失败必须为 false。
export function applyRunFailure(
  result: LabResult, scenarioStarted: boolean, error: unknown,
): void {
  const failure = messageOf(error);
  result.error = failure;
  if (scenarioStarted) {
    result.passed = false;
    if (result.actual === null) {
      result.actual = { failedDuringScenario: true, error: failure };
    }
  } else {
    result.passed = result.actual === null ? null : false;
  }
}
