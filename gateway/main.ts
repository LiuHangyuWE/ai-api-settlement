import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { mountGateway } from "../protocol/http.ts";
import type { Manifest, SnapshotReader } from "../protocol/v1.ts";
import { applySnapshot, computeAccountView, validateSnapshot } from "./account.ts";
import {
  closeLedgerDatabase,
  normalizeManifest,
  openLedgerDatabase,
  validateId,
  writeTransaction,
} from "./db.ts";
import { createGateway } from "./gateway.ts";
import { createVaultReader } from "./rpc.ts";

export type RuntimeOptions = {
  runsRoot?: string;
  rpcUrl?: string;
  port?: number;
  signal?: AbortSignal;
  refreshIntervalMs?: number;
};

export type RunningGateway = {
  url: string;
  close(): Promise<void>;
};

function knownUsers(db: DatabaseSync, manifest: Manifest): string[] {
  const rows = db
    .prepare(
      `SELECT user FROM account_snapshot
       UNION
       SELECT user FROM reservation WHERE status IN ('RESERVED', 'AWAITING_SIGNATURE')`,
    )
    .all() as Array<{ user: string }>;
  return [...new Set([manifest.user, ...rows.map((row) => row.user)])];
}

async function reconcile(
  db: DatabaseSync,
  manifest: Manifest,
  readSnapshot: SnapshotReader,
  signal?: AbortSignal,
): Promise<void> {
  // Reconcile both the manifest primary user and every previously recorded user so
  // any closed-epoch reservations expire before accepting HTTP requests.
  for (const user of knownUsers(db, manifest)) {
    signal?.throwIfAborted();
    const snapshot = validateSnapshot(await readSnapshot(user), user, manifest);
    const failure = writeTransaction(db, () => {
      const applied = applySnapshot(db, manifest, snapshot);
      if (applied.status === "STALE" || applied.status === "ANOMALY") {
        return applied.reason;
      }
      const view = computeAccountView(db, manifest, user, {
        chainVerified: true,
        persistAnomalies: true,
      });
      if (!view) {
        throw new Error("缺少账户快照");
      }
      // EMPTY, FROZEN, CLOSED, PAUSED (refusal), and CLOSING remain queryable;
      // only ledger integrity anomalies block initial reconciliation.
      return view.detectedAnomaly;
    });
    if (failure) {
      throw new Error(`启动核账未通过 ${failure}`);
    }
  }
}

export async function startGateway(
  runId: string,
  options: RuntimeOptions = {},
): Promise<RunningGateway> {
  validateId(runId, "runId");
  if (
    options.refreshIntervalMs !== undefined &&
    (!Number.isInteger(options.refreshIntervalMs) || options.refreshIntervalMs <= 0)
  ) {
    throw new RangeError("refreshIntervalMs must be a positive integer");
  }

  const runDir = resolve(options.runsRoot ?? "runs", runId);
  const rawDeployment = await readFile(join(runDir, "deployment.json"), "utf8");
  const manifest = normalizeManifest(JSON.parse(rawDeployment) as Manifest);
  if (manifest.runId !== runId) {
    throw new Error("deployment runId mismatch");
  }
  if (manifest.vault === manifest.token) {
    throw new Error("token and vault must be distinct");
  }

  const server = Fastify({
    requestTimeout: 10000,
    connectionTimeout: 10000,
    forceCloseConnections: "idle",
  });
  const rpc = createVaultReader(manifest, options.rpcUrl);
  let db: DatabaseSync | undefined;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let inFlightRefresh: Promise<void> | null = null;
  let stopped = false;
  let closing: Promise<void> | undefined;

  function close(): Promise<void> {
    stopped = true;
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
    }
    closing ??= server
      .close()
      .finally(() => {
        rpc.close();
      })
      .finally(async () => {
        if (inFlightRefresh) {
          await inFlightRefresh.catch(() => undefined);
        }
        if (db) {
          closeLedgerDatabase(db);
        }
      });
    return closing;
  }

  async function refreshOnce(): Promise<void> {
    if (stopped || !db || !db.isOpen) {
      return;
    }
    const users = knownUsers(db, manifest);
    for (const user of users) {
      if (stopped || !db || !db.isOpen) {
        return;
      }
      try {
        const snapshot = validateSnapshot(await rpc.readSnapshot(user), user, manifest);
        if (stopped || !db || !db.isOpen) {
          return;
        }
        writeTransaction(db, () => {
          const applied = applySnapshot(db!, manifest, snapshot);
          if (applied.status !== "STALE") {
            computeAccountView(db!, manifest, user, {
              chainVerified: true,
              persistAnomalies: true,
            });
          }
        });
      } catch {
        // Ignore transient polling failures; on-demand requests re-verify chain state.
      }
    }
  }

  try {
    options.signal?.throwIfAborted();
    await rpc.verifyDeployment();
    const gatewayDir = join(runDir, "gateway");
    await mkdir(gatewayDir, { recursive: true });
    db = openLedgerDatabase(join(gatewayDir, "ledger.sqlite"), manifest);
    await reconcile(db, manifest, rpc.readSnapshot, options.signal);

    const api = createGateway({ manifest, db, readSnapshot: rpc.readSnapshot });
    mountGateway(server, api);
    options.signal?.throwIfAborted();
    const url = await server.listen({ host: "127.0.0.1", port: options.port ?? 3001 });

    if (options.refreshIntervalMs !== undefined && !stopped) {
      refreshTimer = setInterval(() => {
        if (stopped || inFlightRefresh) {
          return;
        }
        inFlightRefresh = refreshOnce().finally(() => {
          inFlightRefresh = null;
        });
      }, options.refreshIntervalMs);
      refreshTimer.unref();
    }

    return { url, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function main(): Promise<void> {
  if (process.argv.length !== 3) {
    throw new Error("用法：node gateway/main.ts <runId>");
  }
  const runId = process.argv[2]!;
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const runtime = await startGateway(runId, { signal: controller.signal });
    try {
      if (!controller.signal.aborted) {
        console.log("Gateway ready", runId, runtime.url);
        await new Promise<void>((resolveStop) => {
          controller.signal.addEventListener("abort", () => resolveStop(), { once: true });
        });
      }
    } finally {
      await runtime.close();
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("网关退出", error instanceof Error ? error.message : "未知错误");
    process.exitCode = 1;
  });
}
