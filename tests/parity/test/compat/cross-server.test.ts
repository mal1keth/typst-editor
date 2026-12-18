import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cookies, request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET, type Target } from "../../src/target.js";

const PASSWORD = "correct horse battery staple";
const dataDirs: string[] = [];
let counter = 0;
const newIp = (): string => `10.77.${process.pid % 250}.${(counter++ % 250) + 1}`;

afterAll(async () => {
  await stopAll();
  for (const d of dataDirs) rmSync(d, { recursive: true, force: true });
});

function tokenOf(res: Res): string {
  const t = cookies(res).get("token");
  if (!t) throw new Error("no token cookie");
  return `token=${t.value}`;
}

function schemaVersions(dataDir: string): number[] {
  const db = new Database(join(dataDir, "db.sqlite"), { readonly: true });
  try {
    db.pragma("busy_timeout = 5000");
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'").get();
    if (!has) return [];
    return (db.prepare("SELECT version FROM schema_version ORDER BY version").all() as { version: number }[]).map(
      (r) => r.version,
    );
  } finally {
    db.close();
  }
}

function expectContiguous(v: number[]): void {
  expect(v.length).toBeGreaterThan(0);
  expect(v).toEqual(v.map((_, i) => i + 1));
}

interface Answer {
  status: number;
  body: unknown;
}
async function ask(s: TestServer, path: string, cookie?: string): Promise<Answer> {
  const res = await request(s, "GET", path, cookie === undefined ? {} : { cookie });
  return { status: res.status, body: res.json() };
}

interface HistoryList {
  groups?: unknown[];
}
function groupCount(a: Answer): number {
  const b = a.body;
  if (Array.isArray(b)) return b.length;
  return ((b as HistoryList).groups ?? []).length;
}

async function historyAfter(s: TestServer, path: string, cookie: string, min: number): Promise<Answer> {
  let last = await ask(s, path, cookie);
  for (let i = 0; i < 20 && groupCount(last) < min; i++) {
    await new Promise((r) => setTimeout(r, 200));
    last = await ask(s, path, cookie);
  }
  return last;
}

// Needs both servers; runs in the Rust parity job.
describe.skipIf(TARGET !== "rust")("cross-server data compatibility", () => {
  const directions: [string, Target, Target][] = [
    ["node then rust", "node", "rust"],
    ["rust then node", "rust", "node"],
  ];
  for (const [name, first, second] of directions) {
    describe(name, () => {
      const dataDir = mkdtempSync(join(tmpdir(), "parity-compat-"));
      dataDirs.push(dataDir);

      it("the second server takes over the first one's data and sessions", async () => {
        const email = `compat.${first}.${Date.now()}@example.com`;
        const A = await startServer({ target: first, dataDir });
        let T: string;
        let P: string;
        let S: string;
        let G: string;
        let recorded: [string, Answer][];
        try {
          const reg = await request(A, "POST", "/api/auth/register", {
            json: { email, password: PASSWORD, displayName: "Compat" },
            headers: { "x-real-ip": newIp() },
          });
          expect(reg.status).toBe(201);
          T = tokenOf(reg);
          const proj = await request(A, "POST", "/api/projects", { cookie: T, json: { name: "Compat project" } });
          expect(proj.status).toBe(201);
          P = proj.json<{ id: string }>().id;
          const put = await request(A, "PUT", `/api/projects/${P}/files/main.typ`, {
            cookie: T,
            json: { content: "= Hi from A\n" },
          });
          expect(put.status).toBe(200);
          const add = await request(A, "POST", `/api/projects/${P}/files`, {
            cookie: T,
            json: { path: "img/logo.svg", content: "<svg/>" },
          });
          expect(add.status).toBe(201);
          const share = await request(A, "POST", `/api/projects/${P}/shares`, {
            cookie: T,
            json: { permission: "read" },
          });
          expect(share.status).toBe(201);
          S = share.json<{ token: string }>().token;
          const guest = await request(A, "POST", "/api/auth/guest", { headers: { "x-real-ip": newIp() } });
          expect(guest.status).toBe(201);
          G = tokenOf(guest);

          const histPath = `/api/projects/${P}/history`;
          const requests: [string, string, string | undefined][] = [
            ["me", "/api/auth/me", T],
            ["projects", "/api/projects", T],
            ["project", `/api/projects/${P}`, T],
            ["file", `/api/projects/${P}/files/main.typ`, T],
            ["share", `/api/shares/${S}`, undefined],
            ["history", histPath, T],
            ["guest me", "/api/auth/me", G],
          ];
          // history rows may be committed up to 2 s after the response
          await historyAfter(A, histPath, T, 2);
          recorded = [];
          for (const [label, path, cookie] of requests) recorded.push([label, await ask(A, path, cookie)]);
        } finally {
          await A.stop();
        }
        if (first === "node") expect(schemaVersions(dataDir)).toEqual([]);
        else expectContiguous(schemaVersions(dataDir));

        const B = await startServer({ target: second, dataDir });
        let historyA = 0;
        let afterB: Answer | undefined;
        try {
          const paths: Record<string, [string, string | undefined]> = {
            me: ["/api/auth/me", T],
            projects: ["/api/projects", T],
            project: [`/api/projects/${P}`, T],
            file: [`/api/projects/${P}/files/main.typ`, T],
            share: [`/api/shares/${S}`, undefined],
            history: [`/api/projects/${P}/history`, T],
            "guest me": ["/api/auth/me", G],
          };
          for (const [label, answerA] of recorded) {
            const [path, cookie] = paths[label] as [string, string | undefined];
            const answerB = await ask(B, path, cookie);
            expect(answerB, label).toEqual(answerA);
            if (label === "history") historyA = groupCount(answerA);
          }

          const login = await request(B, "POST", "/api/auth/login", {
            json: { email, password: PASSWORD },
            headers: { "x-real-ip": newIp() },
          });
          expect(login.status).toBe(200);
          const edit = await request(B, "PUT", `/api/projects/${P}/files/main.typ`, {
            cookie: T,
            json: { content: "= Edited on B\n" },
          });
          expect(edit.status).toBe(200);
          // history timestamps have 1 s resolution and the list has no tie-break: keep "newest" unambiguous
          await new Promise((r) => setTimeout(r, 1100));
          const create = await request(B, "POST", `/api/projects/${P}/files`, {
            cookie: T,
            json: { path: "from-b.typ", content: "= B\n" },
          });
          expect(create.status).toBe(201);
          afterB = await historyAfter(B, `/api/projects/${P}/history`, T, historyA + 1);
          expect(afterB.status).toBe(200);
          expect(groupCount(afterB)).toBe(historyA + 1);
          const newest = (afterB.body as { source: string; changedFiles: { path: string }[] }[])[0];
          expect(newest?.source).toBe("file_create");
          expect(newest?.changedFiles.map((f) => f.path)).toContain("from-b.typ");
        } finally {
          await B.stop();
        }
        expectContiguous(schemaVersions(dataDir));
        const v = schemaVersions(dataDir);

        const A2 = await startServer({ target: first, dataDir });
        try {
          const login = await request(A2, "POST", "/api/auth/login", {
            json: { email, password: PASSWORD },
            headers: { "x-real-ip": newIp() },
          });
          expect(login.status).toBe(200);
          const file = await request(A2, "GET", `/api/projects/${P}/files/main.typ`, { cookie: T });
          expect(file.status).toBe(200);
          expect(JSON.stringify(file.json())).toContain("= Edited on B\\n");
          const hist = await ask(A2, `/api/projects/${P}/history`, T);
          expect(hist).toEqual(afterB);
        } finally {
          await A2.stop();
        }
        expect(schemaVersions(dataDir)).toEqual(v);
      }, 180000);
    });
  }
});
