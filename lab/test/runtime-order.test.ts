import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runIntegrated } from "../runtime.ts";

test("E 入口 fixture | A 部署启动前 runDir 必须不存在", async () => {
  const cwd = mkdtempSync(join(process.cwd(), "lab", ".tmp-order-"));
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      let id: unknown = null;
      try {
        const message = JSON.parse(body) as { id?: unknown };
        id = message.id ?? null;
      } catch {
        id = null;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x7a69" }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port;

  try {
    mkdirSync(join(cwd, "chain", "core"), { recursive: true });
    mkdirSync(join(cwd, "gateway"), { recursive: true });
    mkdirSync(join(cwd, "actors"), { recursive: true });
    mkdirSync(join(cwd, "tools"), { recursive: true });
    writeFileSync(join(cwd, "gateway", "main.ts"), "// stub gateway\n");
    writeFileSync(join(cwd, "actors", "index.ts"), "// stub actors\n");
    writeFileSync(join(cwd, "tools", "compile.mjs"), "console.log('stub compile');\n");
    writeFileSync(join(cwd, "chain", "core", "deploy.ts"), [
      'import { existsSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const runId = process.argv[2];",
      'const seen = { exists: existsSync(join(process.cwd(), "runs", runId)) };',
      'writeFileSync(join(process.cwd(), "deploy-seen.json"), JSON.stringify(seen));',
      "console.error('stub deploy stops');",
      "process.exit(1);",
      "",
    ].join("\n"));

    const result = await runIntegrated("BASIC", "order-run", {
      cwd,
      rpcUrl: base,
      statusPort: 0,
    });
    assert.equal(result.passed, null);
    assert.match(result.error ?? "", /A 部署 失败/);
    const seen = JSON.parse(readFileSync(join(cwd, "deploy-seen.json"), "utf8")) as {
      exists: boolean;
    };
    assert.equal(seen.exists, false, "A 部署脚本启动时不得看到已存在的 runDir");
    assert.equal(
      existsSync(join(cwd, "runs", "order-run", "evidence", "result.json")),
      true,
      "失败后仍应写入最终结果",
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(cwd, { recursive: true, force: true });
  }
});
