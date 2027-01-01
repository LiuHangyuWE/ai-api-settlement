import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { waitGateway } from "../gateway-wait.ts";
import type { Manifest } from "../../protocol/v1.ts";

const manifest: Manifest = {
  runId: "fixture-gateway",
  chainId: "31337",
  token: "0x0000000000000000000000000000000000000001",
  vault: "0x0000000000000000000000000000000000000002",
  startBlock: "1",
  user: "0x0000000000000000000000000000000000000003",
  session: "0x0000000000000000000000000000000000000004",
  providerA: "0x0000000000000000000000000000000000000005",
  providerB: "0x0000000000000000000000000000000000000006",
};

test("E 网关等待 fixture | 请求未返回时 AbortSignal 能立即取消", async () => {
  const server = createServer(() => {
    // 故意不返回响应，模拟网关进程中途退出或网络悬挂。
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port;
  const controller = new AbortController();
  const started = Date.now();
  const waiting = waitGateway(base, manifest, 60000, controller.signal);
  setTimeout(() => controller.abort(), 50);
  try {
    await assert.rejects(waiting, /等待已取消/);
    assert.ok(Date.now() - started < 2000, "取消后应立即返回");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
