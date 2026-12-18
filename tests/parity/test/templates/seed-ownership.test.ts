import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, createUser, openDb, type Db } from "../../src/db.js";
import { startGithubMock, type GithubMock } from "../../src/github-mock.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

interface UserRow {
  id: string;
  display_name: string;
  auth_provider: string;
  auth_provider_id: string;
  github_login: string | null;
}

let T: string;
let mock: GithubMock;
let ENV: Record<string, string>;
const dbs: Db[] = [];

function parseCode(req: { body: string; query: URLSearchParams }): string {
  try {
    const parsed: unknown = JSON.parse(req.body);
    if (typeof parsed === "object" && parsed !== null) {
      const code = (parsed as { code?: unknown }).code;
      if (typeof code === "string") return code;
    }
  } catch {
    // not JSON
  }
  return new URLSearchParams(req.body).get("code") ?? req.query.get("code") ?? "";
}

function writeTemplate(dir: string, slug: string, order: number): void {
  const d = join(dir, slug);
  mkdirSync(d, { recursive: true });
  writeFileSync(
    join(d, "template.json"),
    JSON.stringify({
      name: "Doc " + slug,
      category: "legal",
      description: "",
      order,
      updated: "2026-12",
    }),
  );
  writeFileSync(join(d, "main.typ"), "= x\n");
}

function fixtures(dir: string, slugs: string[]): string {
  mkdirSync(dir, { recursive: true });
  slugs.forEach((slug, i) => writeTemplate(dir, slug, i + 1));
  return dir;
}

async function signIn(s: TestServer, code: string): Promise<void> {
  const res = await request(s, "GET", `/api/auth/github/callback?code=${code}&state=st`, {
    cookie: "oauth_state=st",
  });
  expect(res.status).toBe(302);
}

function open(s: TestServer): Db {
  const db = openDb(s);
  dbs.push(db);
  return db;
}

function ownerOf(db: Db, slug: string): string | undefined {
  const row = db.prepare("SELECT owner_id FROM projects WHERE template_slug = ?").get(slug) as
    | { owner_id: string }
    | undefined;
  return row?.owner_id;
}

function systemUsers(db: Db): UserRow[] {
  return db
    .prepare("SELECT * FROM users WHERE auth_provider = 'system' AND auth_provider_id = 'templates'")
    .all() as UserRow[];
}

function userByLogin(db: Db, login: string): UserRow | undefined {
  return db.prepare("SELECT * FROM users WHERE github_login = ?").get(login) as UserRow | undefined;
}

async function restart(s: TestServer, env: Record<string, string>): Promise<TestServer> {
  await s.stop();
  return startServer({ dataDir: s.dataDir, env });
}

beforeAll(async () => {
  T = mkdtempSync(join(tmpdir(), "parity-k3-"));
  mock = await startGithubMock();
  mock.on("POST", /\/login\/oauth\/access_token$/, (req) => ({
    json: { access_token: "tok-" + parseCode(req), token_type: "bearer", scope: "repo,user:email" },
  }));
  mock.on("GET", /\/user$/, (req) =>
    (req.headers["authorization"] ?? "").endsWith("tok-other")
      ? {
          json: {
            id: 5151,
            login: "someone-else",
            name: null,
            avatar_url: "https://example.invalid/b.png",
            email: null,
          },
        }
      : {
          json: {
            id: 4242,
            login: "template-owner",
            name: null,
            avatar_url: "https://example.invalid/a.png",
            email: null,
          },
        },
  );
  ENV = { GITHUB_OAUTH_URL: mock.oauthUrl, GITHUB_API_URL: mock.apiUrl };
});

afterAll(async () => {
  for (const db of dbs) db.close();
  await stopAll();
  await mock.close();
  rmSync(T, { recursive: true, force: true });
});

describe("template ownership", () => {
  it("uses the system user until the configured owner exists, then sign-in hands the templates over", async () => {
    const F = fixtures(join(T, "a"), ["alpha-doc", "beta-doc"]);
    const env = { ...ENV, TEMPLATES_DIR: F, TEMPLATE_OWNER_GITHUB_LOGIN: "template-owner" };
    let s = await startServer({ env });
    const db = open(s);

    const sys = systemUsers(db);
    expect(sys).toHaveLength(1);
    expect(sys[0]?.display_name).toBe("Templates");
    for (const slug of ["alpha-doc", "beta-doc"]) expect(ownerOf(db, slug)).toBe(sys[0]?.id);

    const other = createUser(db, "Other");
    const theirs = createProject(s, db, other);

    await signIn(s, "abc");
    const owner = userByLogin(db, "template-owner");
    expect(owner).toBeDefined();
    expect(owner?.auth_provider).toBe("github");
    expect(owner?.auth_provider_id).toBe("4242");
    for (const slug of ["alpha-doc", "beta-doc"]) expect(ownerOf(db, slug)).toBe(owner?.id);
    const row = db.prepare("SELECT owner_id FROM projects WHERE id = ?").get(theirs) as {
      owner_id: string;
    };
    expect(row.owner_id).toBe(other);
    expect(systemUsers(db)).toHaveLength(1);

    await signIn(s, "abc");
    for (const slug of ["alpha-doc", "beta-doc"]) expect(ownerOf(db, slug)).toBe(owner?.id);

    writeTemplate(F, "gamma-doc", 3);
    s = await restart(s, env);
    const db2 = open(s);
    expect(ownerOf(db2, "gamma-doc")).toBe(owner?.id);
    expect(systemUsers(db2)).toHaveLength(1);
  });

  it("matches the configured owner's GitHub login in any case", async () => {
    let s0 = await startServer({ env: ENV });
    const db0 = open(s0);
    const u = createUser(db0, "Owner", { authProvider: "github", githubLogin: "template-owner" });
    s0 = await restart(s0, {
      ...ENV,
      TEMPLATES_DIR: fixtures(join(T, "b"), ["alpha-doc", "beta-doc"]),
      TEMPLATE_OWNER_GITHUB_LOGIN: "Template-OWNER",
    });
    const db = open(s0);
    for (const slug of ["alpha-doc", "beta-doc"]) expect(ownerOf(db, slug)).toBe(u);
    expect(systemUsers(db)).toHaveLength(0);
  });

  it.each([
    ["the same case", "template-owner"],
    ["a different case", "TEMPLATE-Owner"],
  ])(
    "the GitHub callback hands templates over when the configured owner signs in (%s)",
    async (_, configured) => {
      const s = await startServer({
        env: {
          ...ENV,
          TEMPLATES_DIR: fixtures(join(T, "c-" + configured), ["alpha-doc", "beta-doc"]),
          TEMPLATE_OWNER_GITHUB_LOGIN: configured,
        },
      });
      const db = open(s);
      const sys = systemUsers(db);
      expect(sys).toHaveLength(1);
      for (const slug of ["alpha-doc", "beta-doc"]) expect(ownerOf(db, slug)).toBe(sys[0]?.id);

      await signIn(s, "abc");
      const owner = userByLogin(db, "template-owner");
      expect(owner).toBeDefined();
      for (const slug of ["alpha-doc", "beta-doc"]) expect(ownerOf(db, slug)).toBe(owner?.id);
    },
  );

  it("a sign-in by anyone else hands nothing over", async () => {
    const s = await startServer({
      env: {
        ...ENV,
        TEMPLATES_DIR: fixtures(join(T, "d"), ["alpha-doc"]),
        TEMPLATE_OWNER_GITHUB_LOGIN: "template-owner",
      },
    });
    const db = open(s);
    const sys = systemUsers(db);
    expect(sys).toHaveLength(1);

    await signIn(s, "other");
    expect(userByLogin(db, "someone-else")).toBeDefined();
    expect(ownerOf(db, "alpha-doc")).toBe(sys[0]?.id);
  });
});
