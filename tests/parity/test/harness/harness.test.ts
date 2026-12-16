import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie, tokenFor } from "../../src/auth.js";
import { createProject, createUser, openDb, type Db } from "../../src/db.js";
import { writeFakeTypst } from "../../src/fake-typst.js";
import { startGithubMock } from "../../src/github-mock.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const execFileP = promisify(execFile);
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let server: TestServer;
let db: Db;
let scratch: string;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "parity-selftest-"));
  server = await startServer();
  db = openDb(server);
});

afterAll(async () => {
  db.close();
  await stopAll();
  rmSync(scratch, { recursive: true, force: true });
});

describe("server", () => {
  it("starts and answers /api/health", async () => {
    const res = await request(server, "GET", "/api/health");
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(typeof server.output()).toBe("string");
  });

  it("lists a seeded project for its owner", async () => {
    const userId = createUser(db, "Owner");
    const projectId = createProject(server, db, userId, { "main.typ": "= Hi" });
    const res = await request(server, "GET", "/api/projects", { cookie: await authCookie(userId) });
    expect(res.status).toBe(200);
    const body = res.json<{ owned: { id: string }[]; collaborated: { id: string }[] }>();
    expect(body.owned.map((p) => p.id)).toContain(projectId);
  });

  it("rejects a token signed with another secret", async () => {
    const userId = createUser(db);
    const token = await tokenFor(userId, { secret: "some-other-secret-value-entirely" });
    const res = await request(server, "GET", "/api/auth/me", { cookie: `token=${token}` });
    expect(res.status).toBe(401);
  });

  it("sends a custom header and a JSON body", async () => {
    const res = await request(server, "POST", "/api/auth/login", {
      headers: { "x-parity-test": "1" },
      json: { email: "nobody@example.com", password: "wrong-password" },
    });
    expect(res.status).toBe(401);
  });
});

describe("fake typst", () => {
  const run = (bin: string, out: string) => execFileP(bin, ["compile", "in.typ", out]);

  it("png writes a valid PNG", async () => {
    const bin = writeFakeTypst(scratch, { kind: "png" });
    const out = join(scratch, "out-png.png");
    await run(bin, out);
    expect(readFileSync(out).subarray(0, 8).equals(PNG_SIG)).toBe(true);
  });

  it("png pads to the requested size", async () => {
    const bin = writeFakeTypst(scratch, { kind: "png", bytes: 5000 });
    const out = join(scratch, "out-padded.png");
    await run(bin, out);
    expect(statSync(out).size).toBe(5000);
  });

  it("fail exits 1 with the stderr text", async () => {
    const bin = writeFakeTypst(scratch, { kind: "fail", stderr: "boom from fake" });
    const err = await run(bin, join(scratch, "x.png")).then(
      () => null,
      (e: { code: number; stderr: string }) => e,
    );
    expect(err).not.toBeNull();
    expect(err?.code).toBe(1);
    expect(err?.stderr).toContain("boom from fake");
  });

  it("hang keeps running and survives SIGTERM until SIGKILL", async () => {
    const bin = writeFakeTypst(scratch, { kind: "hang" });
    const child = spawn(bin, ["compile", "in.typ", join(scratch, "h.png")], { stdio: "ignore" });
    let exited = false;
    const done = new Promise<NodeJS.Signals | null>((resolve) =>
      child.on("exit", (_code, signal) => {
        exited = true;
        resolve(signal);
      }),
    );
    await new Promise((r) => setTimeout(r, 500));
    expect(exited).toBe(false);
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    expect(exited).toBe(false);
    child.kill("SIGKILL");
    expect(await done).toBe("SIGKILL");
  });

  it("oversize writes exactly the requested bytes", async () => {
    const bin = writeFakeTypst(scratch, { kind: "oversize", bytes: 123456 });
    const out = join(scratch, "big.png");
    await run(bin, out);
    expect(statSync(out).size).toBe(123456);
    expect(readFileSync(out).subarray(0, 8).equals(PNG_SIG)).toBe(true);
  });

  it("argvLog gets one JSON line per run", async () => {
    const log = join(scratch, "argv.log");
    const bin = writeFakeTypst(scratch, { kind: "png" }, { argvLog: log });
    await run(bin, join(scratch, "a1.png"));
    await run(bin, join(scratch, "a2.png"));
    const lines = readFileSync(log, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]) as { argv: string[]; env: object; cwd: string };
    expect(first.argv).toEqual(["compile", "in.typ", join(scratch, "a1.png")]);
    expect(typeof first.cwd).toBe("string");
    expect(typeof first.env).toBe("object");
  });
});

describe("github mock", () => {
  it("answers registered handlers, records requests and 404s the rest", async () => {
    const mock = await startGithubMock();
    try {
      mock.on("POST", "/api/user", (req) => ({ status: 201, json: { got: req.body, q: req.query.get("a") } }));
      mock.on("GET", /^\/oauth\/.*/, () => ({ body: "plain" }));

      const res = await fetch(`${mock.apiUrl}/user?a=1`, { method: "POST", body: "hello" });
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ got: "hello", q: "1" });

      const res2 = await fetch(`${mock.oauthUrl}/authorize`);
      expect(await res2.text()).toBe("plain");

      const missing = await fetch(`${mock.url}/nothing`);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ message: "Not Found" });

      expect(mock.requests[0]).toMatchObject({ method: "POST", path: "/api/user", body: "hello" });
      expect(mock.requests).toHaveLength(3);
    } finally {
      await mock.close();
    }
  });
});

describe("lifecycle", () => {
  it("stop() is idempotent and stopAll() removes the temp root", async () => {
    const s = await startServer();
    const root = dirname(dirname(s.env.TYPST_BIN));
    expect(existsSync(root)).toBe(true);
    const first = await s.stop();
    const second = await s.stop();
    expect(second).toEqual(first);
    await stopAll();
    expect(existsSync(root)).toBe(false);
  });
});
