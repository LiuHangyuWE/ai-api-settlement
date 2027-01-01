import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runIntegrated } from "../runtime.ts";

test("E 入口 fixture | 缺少 A/C/D 入口时写出失败原因并返回未通过", async () => {
  const cwd = mkdtempSync(join(process.cwd(), "lab", ".tmp-e-"));
  try {
    const result = await runIntegrated("BASIC", "missing-modules", {
      cwd,
      statusPort: 0,
    });
    assert.equal(result.mode, "integrated");
    assert.equal(result.actual, null);
    assert.equal(result.passed, null);
    assert.match(result.error ?? "", /chain\/core\/deploy\.ts/);
    const saved = JSON.parse(
      readFileSync(join(cwd, "runs", "missing-modules", "evidence", "result.json"), "utf8"),
    ) as { error: string; actual: unknown; passed: unknown; expected: Record<string, unknown> };
    assert.equal(saved.actual, null);
    assert.equal(saved.passed, null);
    assert.match(saved.error, /chain\/core\/deploy\.ts/);
    assert.equal(saved.expected.deposit, "10000");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("E 入口 fixture | 已存在的 runDir 被拒绝且不覆盖", async () => {
  const cwd = mkdtempSync(join(process.cwd(), "lab", ".tmp-conflict-"));
  try {
    mkdirSync(join(cwd, "runs", "dup"), { recursive: true });
    await assert.rejects(
      runIntegrated("BASIC", "dup", { cwd, statusPort: 0 }),
      /运行目录已存在/,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
