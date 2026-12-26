import { createHash } from "node:crypto";

export const CASE_IDS = ["BASIC", "S1", "S2", "S3", "S4A", "S4B"] as const;
export type CaseId = (typeof CASE_IDS)[number];

const runIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

export function parseCaseId(value: string): CaseId {
  if (!(CASE_IDS as readonly string[]).includes(value)) {
    throw new Error("未知用例 " + value + "；只支持 " + CASE_IDS.join("、"));
  }
  return value as CaseId;
}

export function assertRunId(value: string): string {
  if (!runIdPattern.test(value)) {
    throw new Error("runId 只能包含英文字母、数字、下划线和短横线，长度 1～64");
  }
  return value;
}

// E 的确定性请求编号：同一 runId 和 tag 总得到同一个编号，不依赖运行顺序。
export function requestId(runId: string, tag: string): string {
  assertRunId(runId);
  const prefix = tag.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 24) || "request";
  const digest = createHash("sha256").update(runId + "\0" + tag).digest("hex").slice(0, 16);
  return (prefix + "-" + digest).slice(0, 64);
}
