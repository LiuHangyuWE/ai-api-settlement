import test from "node:test";
import assert from "node:assert/strict";
import { startStatusServer } from "../status-server.ts";

test("E 状态服务 fixture | 临时端口应答且停止后不可达", async () => {
  const state = { stage: "running", caseId: "BASIC" };
  let result: unknown = null;
  const server = await startStatusServer({
    port: 0,
    getState: () => state,
    getResult: () => result,
  });
  const base = "http://127.0.0.1:" + server.port;
  try {
    const status = await fetch(base + "/");
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), state);

    const notReady = await fetch(base + "/result");
    assert.equal(notReady.status, 404);
    assert.deepEqual(await notReady.json(), { ready: false });

    result = { caseId: "BASIC", passed: true };
    const ready = await fetch(base + "/result");
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), result);

    const missing = await fetch(base + "/missing");
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
  }
  await assert.rejects(fetch(base + "/"));
});
