import http from "node:http";
import type { TestServer } from "./server.js";

export interface Res {
  status: number;
  headers: Record<string, string>;
  setCookies: string[];
  body: Buffer;
  text: string;
  json<T = unknown>(): T;
}

export function request(
  server: TestServer,
  method: string,
  path: string,
  opts: {
    headers?: Record<string, string>;
    cookie?: string;
    json?: unknown;
    body?: string | Buffer;
  } = {},
): Promise<Res> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.cookie !== undefined) headers["cookie"] = opts.cookie;
  let payload: Buffer | undefined;
  if (opts.json !== undefined) {
    payload = Buffer.from(JSON.stringify(opts.json));
    headers["content-type"] = "application/json";
  } else if (opts.body !== undefined) {
    payload = typeof opts.body === "string" ? Buffer.from(opts.body) : opts.body;
  }
  if (payload) headers["content-length"] = String(payload.length);

  return new Promise<Res>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: server.port, method, path, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          const out: Record<string, string> = {};
          let setCookies: string[] = [];
          for (const [name, value] of Object.entries(res.headers)) {
            if (value === undefined) continue;
            const key = name.toLowerCase();
            if (key === "set-cookie") {
              setCookies = Array.isArray(value) ? value : [value];
            } else {
              out[key] = Array.isArray(value) ? value.join(", ") : value;
            }
          }
          const text = body.toString("utf-8");
          resolve({
            status: res.statusCode ?? 0,
            headers: out,
            setCookies,
            body,
            text,
            json<T = unknown>(): T {
              try {
                return JSON.parse(text) as T;
              } catch {
                throw new Error(`Response body is not JSON: ${text}`);
              }
            },
          });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
