import test from "node:test";
import assert from "node:assert/strict";
import { waitForExit } from "../process.ts";
import { poll } from "../verify.ts";

test("E 轮询 fixture | AbortSignal 取消等待，不等到 60 秒超时", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const running = poll(
    async () => "not-ready",
    () => false,
    60000,
    100,
    controller.signal,
  );
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(running, /等待已取消/);
  assert.ok(Date.now() - started < 2000, "取消后应立即返回");
});

test("E 进程等待 fixture | 正常退出和超时后都不残留定时器", async () => {
  const timeoutCount = () =>
    process.getActiveResourcesInfo().filter(item => item === "Timeout").length;

  const initial = timeoutCount();
  assert.equal(await waitForExit(Promise.resolve(0), 10000), true);
  assert.equal(timeoutCount(), initial);

  const pending = new Promise<number>(() => {});
  assert.equal(await waitForExit(pending, 10), false);
  assert.equal(timeoutCount(), initial);
});
