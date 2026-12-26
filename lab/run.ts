import { join } from "node:path";
import { assertRunId, parseCaseId } from "./ids.ts";
import { runIntegrated } from "./runtime.ts";

const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error("用法：node lab/run.ts <caseId> <runId>");
  console.error("caseId：BASIC、S1、S2、S3、S4A、S4B");
  process.exit(2);
}

try {
  const caseId = parseCaseId(args[0]);
  const runId = assertRunId(args[1]);
  const result = await runIntegrated(caseId, runId);
  const path = join("runs", runId, "evidence", "result.json");
  console.log(JSON.stringify({
    caseId,
    runId,
    passed: result.passed,
    error: result.error,
    result: path,
    evidence: result.evidence,
  }, null, 2));
  if (result.passed !== true) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
