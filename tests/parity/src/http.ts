import http from "node:http";
import { expect } from "vitest";
import type { TestServer } from "./server.js";

export interface Res {
  status: number;
  headers: Record<string, string>;
  setCookies: string[];
  body: Buffer;
  text: string;
  json<T = unknown>(): T;
}

export function cookies(
  res: Res,
): Map<string, { value: string; attrs: Record<string, string | true> }> {
  const out = new Map<string, { value: string; attrs: Record<string, string | true> }>();
  for (const line of res.setCookies) {
    const parts = line.split(";");
    const first = parts[0] ?? "";
    const eq = first.indexOf("=");
    const name = (eq < 0 ? first : first.slice(0, eq)).trim();
    const value = eq < 0 ? "" : first.slice(eq + 1).trim();
    const attrs: Record<string, string | true> = {};
    for (const raw of parts.slice(1)) {
      const part = raw.trim();
      if (part === "") continue;
      const i = part.indexOf("=");
      if (i < 0) attrs[part.toLowerCase()] = true;
      else attrs[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
    }
    out.set(name, { value, attrs });
  }
  return out;
}

/** The first session cookie a response sets, as a Cookie header; null when it sets none (clearing it is none). */
export function sessionCookie(res: Res): string | null {
  return res.setCookies.map((line) => line.split(";")[0]!).find((c) => /^token=./.test(c)) ?? null;
}

/** The response signs the user in for `seconds`; returns the token. */
export function expectSession(res: Res, seconds: number): string {
  const t = cookies(res).get("token");
  expect(t?.value).toBeTruthy();
  expect(t?.attrs).toEqual({ "max-age": String(seconds), path: "/", httponly: true, samesite: "Lax" });
  return t!.value;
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
  // A caller-supplied content-length (any case) is sent unchanged and none is added (D-007).
  const hasLength = Object.keys(headers).some((k) => k.toLowerCase() === "content-length");
  if (payload && !hasLength) headers["content-length"] = String(payload.length);

  return new Promise<Res>((resolve, reject) => {
    let settled = false;
    let gotResponse = false;
    let broken = false;
    let pending: NodeJS.Timeout | undefined;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (pending) clearTimeout(pending);
      fn();
    };
    const req = http.request(
      { host: "127.0.0.1", port: server.port, method, path, headers },
      (res) => {
        gotResponse = true;
        const chunks: Buffer[] = [];
        const finish = () => {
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
          done(() =>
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
            }),
          );
        };
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", (err: NodeJS.ErrnoException) => {
          // After a broken pipe the socket may close mid-body: keep what arrived.
          if (broken || err.code === "ECONNRESET" || err.code === "EPIPE") finish();
          else done(() => reject(err));
        });
        res.on("aborted", () => {
          if (broken) finish();
        });
        res.on("close", () => {
          if (broken) finish();
        });
        res.on("end", finish);
      },
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE" || err.code === "ECONNRESET") {
        broken = true;
        if (gotResponse) return; // the response handler settles the promise
        // Broken pipe while writing the body: give a response up to 1 s to show up.
        pending ??= setTimeout(() => done(() => reject(err)), 1000);
        return;
      }
      done(() => reject(err));
    });
    if (payload) req.write(payload);
    req.end();
  });
}
