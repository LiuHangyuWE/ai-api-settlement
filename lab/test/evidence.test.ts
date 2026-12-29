import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EvidenceWriter } from "../evidence.ts";

test("E 证据 fixture | 首次写入前不创建运行目录", async () => {
  const cwd = mkdtempSync(join(process.cwd(), "lab", ".tmp-evidence-"));
  try {
    const writer = new EvidenceWriter(join(cwd, "runs", "run-1", "evidence"));
    assert.equal(existsSync(join(cwd, "runs")), false);
    await writer.save("probe.json", { ok: true });
    assert.equal(existsSync(join(cwd, "runs", "run-1", "evidence", "probe.json")), true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
