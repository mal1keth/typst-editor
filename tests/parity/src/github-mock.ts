import http from "node:http";
import type { AddressInfo } from "node:net";
import { atEnd } from "./server.js";

interface MockRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: string;
}
interface MockResponse {
  status?: number;
  json?: unknown;
  body?: string;
  headers?: Record<string, string>;
}

export interface GithubMock {
  url: string;
  oauthUrl: string;
  apiUrl: string;
  requests: { method: string; path: string; headers: Record<string, string>; body: string }[];
  on(method: string, path: string | RegExp, handler: (req: MockRequest) => MockResponse): void;
  close(): Promise<void>;
}

export async function startGithubMock(): Promise<GithubMock> {
  const handlers: {
    method: string;
    path: string | RegExp;
    handler: (req: MockRequest) => MockResponse;
  }[] = [];
  const requests: GithubMock["requests"] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = (req.method ?? "GET").toUpperCase();
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
      }
      const body = Buffer.concat(chunks).toString("utf-8");
      // Path matching rule (D-007): the raw path part of req.url as received (prefix and
      // percent-encoding kept, e.g. "heads%2Fmain"), query excluded (handlers get it as `query`).
      const rawUrl = req.url ?? "/";
      const qIdx = rawUrl.indexOf("?");
      const path = qIdx < 0 ? rawUrl : rawUrl.slice(0, qIdx);
      requests.push({ method, path, headers, body });

      const match = handlers.find(
        (h) =>
          h.method === method &&
          (typeof h.path === "string" ? h.path === path : h.path.test(path)),
      );
      if (!match) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }
      let out: MockResponse;
      try {
        out = match.handler({ method, path, query: url.searchParams, headers, body });
      } catch (err) {
        out = {
          status: 500,
          json: { message: err instanceof Error ? err.message : String(err) },
        };
      }
      const outHeaders: Record<string, string> = { ...out.headers };
      let payload = out.body ?? "";
      if (out.json !== undefined) {
        payload = JSON.stringify(out.json);
        outHeaders["content-type"] = "application/json";
      }
      res.writeHead(out.status ?? 200, outHeaders);
      res.end(payload);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;

  const mock: GithubMock = {
    url,
    oauthUrl: `${url}/oauth`,
    apiUrl: `${url}/api`,
    requests,
    on(method, path, handler) {
      handlers.push({ method: method.toUpperCase(), path, handler });
    },
    close() {
      return new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
  atEnd(() => mock.close());
  return mock;
}
