import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

export type StatusServer = {
  port: number;
  close: () => Promise<void>;
};

function json(response: ServerResponse, status: number, body: unknown) {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.end(JSON.stringify(body));
}

function route(request: IncomingMessage): string {
  const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  return path;
}

// 只绑定回环地址，只提供运行状态和结果查询。
export async function startStatusServer(options: {
  port: number;
  host?: string;
  getState: () => unknown;
  getResult: () => unknown;
}): Promise<StatusServer> {
  const host = options.host ?? "127.0.0.1";
  const server = createServer((request, response) => {
    if (request.method !== "GET") {
      json(response, 405, { error: "METHOD_NOT_ALLOWED" });
      return;
    }
    const path = route(request);
    if (path === "/" || path === "/status") {
      json(response, 200, options.getState());
      return;
    }
    if (path === "/result") {
      const result = options.getResult();
      if (result === null || result === undefined) {
        json(response, 404, { ready: false });
      } else {
        json(response, 200, result);
      }
      return;
    }
    json(response, 404, { error: "NOT_FOUND" });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    throw new Error("无法获取实验台状态端口");
  }
  return {
    port: address.port,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
