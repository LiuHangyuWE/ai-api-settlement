// In-process, keyed mutex. The lab owns one Actors instance per dataDir.
export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();

  async acquire(key: string): Promise<() => void> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const tail = previous.then(() => gate);
    this.tails.set(key, tail);
    await previous;

    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseGate();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    };
  }

  async acquireMany(keys: readonly string[]): Promise<() => void> {
    const releases: Array<() => void> = [];
    try {
      for (const key of keys) {
        releases.push(await this.acquire(key));
      }
    } catch (error) {
      for (const release of releases.reverse()) release();
      throw error;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const release of releases.reverse()) release();
    };
  }
}

export function requestLockKey(requestId: string): string {
  return `request:${requestId}`;
}

export function pairLockKey(user: string, epoch: string, provider: string): string {
  return `pair:${user}:${epoch}:${provider}`;
}
