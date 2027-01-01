export type Mismatch = { path: string; expected: unknown; actual: unknown };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(value: unknown): boolean {
  return value === undefined;
}

// 只核对 expected 中列出的字段；actual 可以带额外的证据字段。
export function compareExpected(expected: unknown, actual: unknown, path = ""): Mismatch[] {
  if (isPlainObject(expected)) {
    if (!isPlainObject(actual)) {
      return [{ path: path || "actual", expected, actual }];
    }
    const mismatches: Mismatch[] = [];
    for (const key of Object.keys(expected)) {
      const child = path ? path + "." + key : key;
      if (!Object.hasOwn(actual, key) || isMissing(actual[key])) {
        mismatches.push({ path: child, expected: expected[key], actual: undefined });
        continue;
      }
      mismatches.push(...compareExpected(expected[key], actual[key], child));
    }
    return mismatches;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) {
      return [{ path: path || "actual", expected, actual }];
    }
    const mismatches: Mismatch[] = [];
    expected.forEach((item, index) => {
      mismatches.push(...compareExpected(item, actual[index], path + "[" + index + "]"));
    });
    return mismatches;
  }
  if (!Object.is(expected, actual)) {
    return [{ path: path || "actual", expected, actual }];
  }
  return [];
}

export function formatMismatches(mismatches: Mismatch[]): string {
  return mismatches
    .slice(0, 8)
    .map(item => item.path + " 期望 " + JSON.stringify(item.expected) + "，实际 " + JSON.stringify(item.actual))
    .join("；");
}

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("等待已取消"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("等待已取消"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function poll<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  timeoutMs: number,
  intervalMs = 200,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  let lastValue: T | null = null;
  while (true) {
    if (signal?.aborted) throw new Error("等待已取消");
    try {
      const value = await read();
      lastValue = value;
      if (accept(value)) return value;
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw new Error("等待已取消");
    }
    if (Date.now() >= deadline) {
      if (lastError && lastValue === null) {
        throw new Error("等待超时，最后一次错误：" + messageOf(lastError));
      }
      throw new Error("等待超时，最后一次返回值：" + JSON.stringify(lastValue));
    }
    await wait(intervalMs, signal);
  }
}
