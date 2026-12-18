import { execFile, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../src/target.js";
import { authCookie, tokenFor } from "../../src/auth.js";
import { createProject, createUser, openDb, type Db } from "../../src/db.js";
import { writeFakeTypst } from "../../src/fake-typst.js";
import { startGithubMock } from "../../src/github-mock.js";
import { cookies, request, type Res } from "../../src/http.js";
import { AddrInUseError, retryOnAddrInUse, startServer, stopAll, type TestServer } from "../../src/server.js";

const execFileP = promisify(execFile);
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let server: TestServer;
let db: Db | undefined;
let scratch: string;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "parity-selftest-"));
  server = await startServer();
  db = openDb(server);
});

function theDb(): Db {
  if (!db) throw new Error("db not opened");
  return db;
}

const aliveCheck = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

afterAll(async () => {
  db?.close();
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

  it("starts the requested target regardless of PARITY_TARGET", async () => {
    const other = await startServer({ target: "node" });
    expect(other.target).toBe("node");
    await other.stop();
  });

  it("lists a seeded project for its owner", async () => {
    const userId = createUser(theDb(), "Owner");
    const projectId = createProject(server, theDb(), userId, { "main.typ": "= Hi" });
    const res = await request(server, "GET", "/api/projects", { cookie: await authCookie(userId) });
    expect(res.status).toBe(200);
    const body = res.json<{ owned: { id: string }[]; collaborated: { id: string }[] }>();
    expect(body.owned.map((p) => p.id)).toContain(projectId);
  });

  it("rejects a token signed with another secret", async () => {
    const userId = createUser(theDb());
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

  it("delivers custom headers to the server", async () => {
    const bad = await request(server, "POST", "/api/auth/logout", {
      headers: { origin: "http://evil.example" },
    });
    expect(bad.status).toBe(403);
    expect(bad.json()).toEqual({ error: "Cross-site request refused" });
    const ok = await request(server, "POST", "/api/auth/logout");
    expect(ok.status).toBe(200);
  });

  it("cookies() parses a cleared token cookie", async () => {
    const res = await request(server, "POST", "/api/auth/logout");
    expect(cookies(res).get("token")).toEqual({
      value: "",
      attrs: { "max-age": "0", path: "/" },
    });
  });

  it("cookies() lets a later line win and keeps bare attributes", () => {
    const res = {
      setCookies: ["a=1; Path=/", "b=x=y; HttpOnly; Max-Age=5", "a=2; SameSite=Lax"],
    } as unknown as Res;
    const map = cookies(res);
    expect(map.get("a")).toEqual({ value: "2", attrs: { samesite: "Lax" } });
    expect(map.get("b")).toEqual({ value: "x=y", attrs: { httponly: true, "max-age": "5" } });
  });

  it("keeps a caller-supplied Content-Length", async () => {
    const res = await request(server, "POST", "/api/auth/login", {
      headers: { "Content-Length": "2" },
      body: "{}",
    });
    expect([400, 401]).toContain(res.status);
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
    const first = JSON.parse(lines[0]) as { args: string[]; env: object; cwd: string };
    expect(first.args).toEqual(["compile", "in.typ", join(scratch, "a1.png")]);
    expect(typeof first.cwd).toBe("string");
    expect(typeof first.env).toBe("object");
  });
});

describe("fake typst, D-007 log", () => {
  it("hang under execFile with a timeout is killed and logged", async () => {
    const log = join(scratch, "hang.log");
    const bin = writeFakeTypst(scratch, { kind: "hang" }, { argvLog: log });
    const err = await new Promise<{ killed?: boolean; signal?: string } | null>((resolve) => {
      execFile(
        bin,
        ["compile", "in.typ", join(scratch, "hang.png")],
        { timeout: 500, killSignal: "SIGKILL" },
        (e) => resolve(e as { killed?: boolean; signal?: string } | null),
      );
    });
    expect(err?.killed).toBe(true);
    expect(err?.signal).toBe("SIGKILL");
    const lines = readFileSync(log, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const { pid } = JSON.parse(lines[0]) as { pid: number };
    expect(aliveCheck(pid)).toBe(false);
  });

  it("log line has pid, cwd, args, env and packagePathEntries", async () => {
    const pkg = mkdtempSync(join(scratch, "pkg-"));
    mkdirSync(join(pkg, "x"));
    const log = join(scratch, "shape.log");
    const bin = writeFakeTypst(scratch, { kind: "png" }, { argvLog: log });
    const argv = ["compile", "in.typ", join(scratch, "shape.png")];
    await execFileP(bin, argv, {
      env: { ...process.env, TYPST_PACKAGE_PATH: pkg, HTTPS_PROXY: "http://127.0.0.1:9", no_proxy: undefined },
    });
    const line = JSON.parse(readFileSync(log, "utf-8").trim()) as {
      pid: number;
      cwd: string;
      args: string[];
      env: Record<string, string | null>;
      packagePathEntries: string[] | null;
    };
    expect(typeof line.pid).toBe("number");
    expect(typeof line.cwd).toBe("string");
    expect(line.args).toEqual(argv);
    expect(line.env.TYPST_PACKAGE_PATH).toBe(pkg);
    expect(line.env.HTTPS_PROXY).toBe("http://127.0.0.1:9");
    expect(line.env.no_proxy).toBeNull();
    expect(line.packagePathEntries).toEqual(["x"]);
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

describe("github mock paths and errors", () => {
  it("matches the raw percent-encoded path and passes the query", async () => {
    const mock = await startGithubMock();
    try {
      const path = "/api/repos/o/r/git/ref/heads%2Fmain";
      let seen: string | null = null;
      mock.on("GET", path, (req) => {
        seen = req.query.get("x");
        return { json: { ok: true } };
      });
      const res = await request({ port: new URL(mock.url).port } as unknown as TestServer, "GET", `${path}?x=1`);
      expect(res.status).toBe(200);
      expect(seen).toBe("1");
      expect(mock.requests[0]?.path).toBe(path);
    } finally {
      await mock.close();
    }
  });

  it("answers 500 with the message when a handler throws", async () => {
    const mock = await startGithubMock();
    try {
      mock.on("GET", "/api/boom", () => {
        throw new Error("kaboom");
      });
      const res = await fetch(`${mock.apiUrl}/boom`);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ message: "kaboom" });
      expect(mock.requests).toHaveLength(1);
    } finally {
      await mock.close();
    }
  });
});

describe("createUser defaults", () => {
  it("derives authProviderId and stores the github token", () => {
    const d = theDb();
    const row = (id: string) =>
      d.prepare("SELECT auth_provider, auth_provider_id, github_access_token FROM users WHERE id = ?").get(id) as {
        auth_provider: string;
        auth_provider_id: string;
        github_access_token: string | null;
      };
    const e = row(createUser(d, "E", { authProvider: "email", email: "e@example.com" }));
    expect(e.auth_provider_id).toBe("e@example.com");
    const g = row(createUser(d, "G", { authProvider: "github", githubId: 77, githubAccessToken: "tok" }));
    expect(g.auth_provider_id).toBe("77");
    expect(g.github_access_token).toBe("tok");
    const l = createUser(d, "L");
    expect(row(l)).toMatchObject({ auth_provider: "local", auth_provider_id: l });
    expect(row(createUser(d, "X", { authProviderId: "custom" })).auth_provider_id).toBe("custom");
  });
});

function dirSize(dir: string): number {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    n += e.isDirectory() ? dirSize(p) : statSync(p).size;
  }
  return n;
}

describe("lifecycle", () => {
  it("stop() kills a hung fake typst started by the server (process group)", async () => {
    const tdir = mkdtempSync(join(scratch, "tpl-"));
    const src = join(REPO_ROOT, "templates");
    const dirs = readdirSync(src, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("_"))
      .map((d) => ({ name: d.name, size: dirSize(join(src, d.name)) }))
      .sort((a, b) => a.size - b.size);
    expect(dirs.length).toBeGreaterThan(0);
    cpSync(join(src, dirs[0].name), join(tdir, dirs[0].name), { recursive: true });
    const log = join(scratch, "srv-hang.log");
    const bin = writeFakeTypst(mkdtempSync(join(scratch, "bin-")), { kind: "hang" }, { argvLog: log });
    const s = await startServer({ env: { TYPST_BIN: bin, TEMPLATES_DIR: tdir } });
    const deadline = Date.now() + 20_000;
    while (!existsSync(log) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(log)).toBe(true);
    const { pid } = JSON.parse(readFileSync(log, "utf-8").trim().split("\n")[0]) as { pid: number };
    await s.stop();
    const end = Date.now() + 2000;
    while (aliveCheck(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect(aliveCheck(pid)).toBe(false);
  });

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

describe("harness robustness", () => {
  it("an explicit port that is taken fails and is not retried", async () => {
    const socks = new Set<net.Socket>();
    const blocker = net.createServer((sk) => {
      socks.add(sk);
      sk.on("error", () => undefined);
    });
    await new Promise<void>((r) => blocker.listen(0, r)); // all interfaces, like the server
    const port = (blocker.address() as net.AddressInfo).port;
    try {
      await expect(startServer({ port })).rejects.toThrow(/exited before becoming ready|did not become ready/);
    } finally {
      for (const sk of socks) sk.destroy();
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  });

  it("retryOnAddrInUse retries a collision with a fresh port, up to 3 attempts", async () => {
    const ports = [1, 2, 3, 4];
    const seen: number[] = [];
    const res = await retryOnAddrInUse(
      async (port) => {
        seen.push(port);
        if (port < 3) throw new AddrInUseError("in use");
        return port;
      },
      async () => ports.shift() as number,
    );
    expect(res).toBe(3);
    expect(seen).toEqual([1, 2, 3]);

    let calls = 0;
    await expect(
      retryOnAddrInUse(
        async () => {
          calls++;
          throw new AddrInUseError("in use");
        },
        async () => 9,
      ),
    ).rejects.toBeInstanceOf(AddrInUseError);
    expect(calls).toBe(3);
  });

  it("retryOnAddrInUse does not retry any other failure", async () => {
    let calls = 0;
    await expect(
      retryOnAddrInUse(
        async () => {
          calls++;
          throw new Error("boom");
        },
        async () => 9,
      ),
    ).rejects.toThrow("boom");
    expect(calls).toBe(1);
  });

  it("request() resolves with a 413 sent before the socket is destroyed mid-body", async () => {
    const raw = net.createServer((sock) => {
      let buf = "";
      sock.on("error", () => undefined);
      sock.on("data", (d) => {
        buf += d.toString("latin1");
        if (!buf.includes("\r\n\r\n")) return;
        const body = '{"error":"too large"}';
        sock.write(
          `HTTP/1.1 413 Payload Too Large\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`,
          () => setTimeout(() => sock.destroy(), 100),
        );
        sock.removeAllListeners("data");
        sock.pause(); // stop reading, so the client stays blocked sending its 10 MiB
      });
    });
    await new Promise<void>((r) => raw.listen(0, "127.0.0.1", r));
    const port = (raw.address() as net.AddressInfo).port;
    try {
      const fake = { port } as unknown as TestServer;
      const res = await request(fake, "POST", "/x", { body: Buffer.alloc(10 * 1024 * 1024, 97) });
      expect(res.status).toBe(413);
      expect(res.json()).toEqual({ error: "too large" });
    } finally {
      await new Promise<void>((r) => raw.close(() => r()));
    }
  });
});
