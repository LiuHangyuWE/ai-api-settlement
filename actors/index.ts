import { resolve } from "node:path";
import type { ActorDeps, Actors } from "../protocol/v1.ts";
import { Orchestrator } from "./orchestrator.ts";
import { ActorStore } from "./store.ts";
import type { CloseSigners, SignerLike } from "./crypto.ts";
import {
  ActorError,
  isRecord,
  validateDataDir,
  validateEpoch,
  validateManifest
} from "./validation.ts";

export { ActorError } from "./validation.ts";
export type { ActorErrorCode } from "./validation.ts";

export type ActorHandle = Actors & {
  /** Waits for in-flight calls, then releases the three SQLite handles. */
  close(): Promise<void>;
};

type ValidatedDeps = {
  manifest: ReturnType<typeof validateManifest>;
  epoch: string;
  dataDir: string;
  gateway: ActorDeps["gateway"];
  session: SignerLike;
  providers: CloseSigners;
};

function validateDeps(deps: ActorDeps): ValidatedDeps {
  if (!isRecord(deps)) throw new ActorError("INVALID", "ActorDeps must be an object");
  const manifest = validateManifest(deps.manifest);
  const epoch = validateEpoch(deps.epoch);
  const dataDir = resolve(validateDataDir(deps.dataDir));

  if (!isRecord(deps.gateway)) throw new ActorError("INVALID", "deps.gateway must be an object");
  for (const method of ["reserve", "confirm", "lookup", "refuse", "account", "prepareClose"] as const) {
    if (typeof deps.gateway[method] !== "function") {
      throw new ActorError("INVALID", `deps.gateway.${method} must be a function`);
    }
  }

  if (!isRecord(deps.providers)) {
    throw new ActorError("INVALID", "deps.providers must contain A and B signers");
  }
  const session = deps.session as unknown;
  const signerA = deps.providers.A as unknown;
  const signerB = deps.providers.B as unknown;
  if (!isRecord(session) || typeof session.signTypedData !== "function") {
    throw new ActorError("INVALID", "deps.session must provide signTypedData");
  }
  if (!isRecord(signerA) || typeof signerA.signTypedData !== "function") {
    throw new ActorError("INVALID", "deps.providers.A must provide signTypedData");
  }
  if (!isRecord(signerB) || typeof signerB.signTypedData !== "function") {
    throw new ActorError("INVALID", "deps.providers.B must provide signTypedData");
  }

  return {
    manifest,
    epoch,
    dataDir,
    gateway: deps.gateway,
    session: deps.session,
    providers: deps.providers
  };
}

export async function createActors(deps: ActorDeps): Promise<ActorHandle> {
  const validated = validateDeps(deps);
  const store = new ActorStore(validated.manifest, validated.epoch, validated.dataDir);
  const orchestrator = new Orchestrator({
    manifest: validated.manifest,
    epoch: validated.epoch,
    gateway: validated.gateway,
    session: validated.session,
    providers: validated.providers,
    store
  });
  try {
    orchestrator.initialize();
  } catch (error) {
    try {
      store.close();
    } catch {
      // Keep the initialization failure as the primary error.
    }
    throw error;
  }

  let closed = false;
  let closePromise: Promise<void> | null = null;
  const inflight = new Set<Promise<unknown>>();

  function track<T>(operation: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new ActorError("CLOSED", "actors instance is closed"));
    let promise: Promise<T>;
    try {
      promise = operation();
    } catch (error) {
      return Promise.reject(error);
    }
    inflight.add(promise);
    promise.then(
      () => {
        inflight.delete(promise);
      },
      () => {
        inflight.delete(promise);
      }
    );
    return promise;
  }

  return {
    invoke: (call) => track(() => orchestrator.invoke(call)),
    recover: (requestId) => track(() => orchestrator.recover(requestId)),
    latest: (provider) => track(() => orchestrator.latest(provider)),
    history: (provider) => track(() => orchestrator.history(provider)),
    signClose: (list) => track(() => orchestrator.signClose(list)),
    close: () => {
      if (closePromise !== null) return closePromise;
      closed = true;
      closePromise = (async () => {
        await Promise.allSettled([...inflight]);
        store.close();
      })();
      return closePromise;
    }
  };
}
