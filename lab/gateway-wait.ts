import type { Account, Manifest } from "../protocol/v1.ts";
import { poll } from "./verify.ts";

export async function readGatewayAccount(
  base: string, user: string, signal: AbortSignal,
): Promise<Account> {
  const timeout = AbortSignal.timeout(8000);
  const response = await fetch(base + "/accounts/" + encodeURIComponent(user), {
    signal: AbortSignal.any([signal, timeout]),
  });
  const value = await response.json() as { code?: string; message?: string };
  if (!response.ok) {
    throw new Error(value.code ?? ("Gateway HTTP " + response.status));
  }
  return value as Account;
}

// 轮询可被 AbortSignal 取消，网关进程早退时不会留下后台定时器或网络请求。
export async function waitGateway(
  base: string, manifest: Manifest, timeoutMs: number, signal: AbortSignal,
) {
  return poll(
    () => readGatewayAccount(base, manifest.user, signal),
    value => value.runId === manifest.runId
      && value.epoch === "1"
      && value.session.toLowerCase() === manifest.session.toLowerCase()
      && value.phase === "ACTIVE"
      && value.gate === "OPEN"
      && value.available !== null,
    timeoutMs,
    250,
    signal,
  );
}
