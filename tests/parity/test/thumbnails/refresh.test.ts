import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authCookie } from '../../src/auth.js';
import { createProject, createUser, openDb, projectDir, type Db } from '../../src/db.js';
import { writeFakeTypst } from '../../src/fake-typst.js';
import { startGithubMock, type GithubMock } from '../../src/github-mock.js';
import { request } from '../../src/http.js';
import { startServer, stopAll, type TestServer } from '../../src/server.js';

interface FakeTypstCall {
  pid: number;
  cwd: string;
  args: string[];
  env: Record<string, string | null>;
  packagePathEntries: string[] | null;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(
  fn: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error('timed out: ' + label);
    await sleep(100);
  }
}

function readCalls(log: string): FakeTypstCall[] {
  let text: string;
  try {
    text = readFileSync(log, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as FakeTypstCall);
}

function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function callsFor(s: TestServer, log: string, projectId: string): FakeTypstCall[] {
  const dir = realpathSync(projectDir(s, projectId));
  return readCalls(log).filter((c) => c.args.length >= 14 && realpathOr(c.args[2] ?? '') === dir);
}

function calls(s: TestServer, log: string, projectId: string): number {
  return callsFor(s, log, projectId).length;
}

function regularFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((n) => lstatSync(join(dir, n)).isFile())
      .sort();
  } catch {
    return [];
  }
}

async function expectRender(
  s: TestServer,
  log: string,
  projId: string,
  change: () => Promise<void>,
): Promise<void> {
  const n0 = calls(s, log, projId);
  await change();
  await sleep(300);
  expect(calls(s, log, projId)).toBe(n0);
  await waitFor(() => calls(s, log, projId) === n0 + 1, 10000, 'one render after change');
  await sleep(2500);
  expect(calls(s, log, projId)).toBe(n0 + 1);
}

async function expectNoRender(
  s: TestServer,
  log: string,
  projId: string,
  change: () => Promise<void>,
): Promise<void> {
  const n0 = calls(s, log, projId);
  await change();
  await sleep(4000);
  expect(calls(s, log, projId)).toBe(n0);
}

const T = mkdtempSync(join(tmpdir(), 'parity-thumb-refresh-'));
const L = join(T, 'calls.log');
let mock: GithubMock;
let server: TestServer;
let db: Db;
let owner: string;
let cookie: string;
const dbs: Db[] = [];

function id(slug: string): string {
  const row = db.prepare('SELECT id FROM projects WHERE template_slug = ?').get(slug) as
    | { id: string }
    | undefined;
  if (!row) throw new Error('no project for slug ' + slug);
  return row.id;
}

async function put(s: TestServer, ck: string, projId: string, content: string): Promise<void> {
  const res = await request(s, 'PUT', `/api/projects/${projId}/files/main.typ`, {
    cookie: ck,
    json: { content },
  });
  expect(res.status).toBe(200);
}

async function patch(projId: string, body: unknown): Promise<void> {
  const res = await request(server, 'PATCH', `/api/projects/${projId}`, { cookie, json: body });
  expect(res.status).toBe(200);
}

beforeAll(async () => {
  mkdirSync(join(T, 'b'), { recursive: true });
  const png = writeFakeTypst(join(T, 'b'), { kind: 'png' }, { argvLog: L });
  mock = await startGithubMock();
  mock.on('GET', /\/repos\/parity-owner\/parity-repo\/git\/ref\/heads(\/|%2F)main$/i, () => ({
    json: { ref: 'refs/heads/main', object: { sha: 'c0ffee01', type: 'commit' } },
  }));
  mock.on('GET', /\/repos\/parity-owner\/parity-repo\/git\/trees\/c0ffee01$/, () => ({
    json: {
      sha: 'c0ffee01',
      truncated: false,
      tree: [{ path: 'main.typ', mode: '100644', type: 'blob', sha: 'b10b01', size: 9 }],
    },
  }));
  mock.on('GET', /\/repos\/parity-owner\/parity-repo\/git\/blobs\/b10b01$/, () => ({
    json: {
      sha: 'b10b01',
      encoding: 'base64',
      content: Buffer.from('= Pulled\n').toString('base64'),
      size: 9,
    },
  }));

  const TD = join(T, 'templates');
  const defs: [string, string, number][] = [
    ['ref-a', 'Ref A', 1],
    ['ref-b', 'Ref B', 2],
    ['ref-gh', 'Ref GH', 3],
  ];
  for (const [slug, name, order] of defs) {
    const d = join(TD, slug);
    mkdirSync(d, { recursive: true });
    writeFileSync(
      join(d, 'template.json'),
      JSON.stringify({ name, category: 'legal', description: '', order, updated: '2026-12' }),
    );
    writeFileSync(join(d, 'main.typ'), '= Ref\n');
    writeFileSync(join(d, 'alt.typ'), '= Alt\n');
  }
  server = await startServer({
    env: {
      TEMPLATES_DIR: TD,
      TYPST_BIN: png,
      THUMBNAIL_DEBOUNCE_MS: '1500',
      GITHUB_API_URL: mock.apiUrl,
      GITHUB_OAUTH_URL: mock.oauthUrl,
    },
  });
  db = openDb(server);
  dbs.push(db);
  for (const [slug] of defs) {
    await waitFor(
      async () => (await request(server, 'GET', `/api/templates/${slug}/thumbnail.png`)).status === 200,
      15000,
      'thumbnail ' + slug,
    );
  }
  await sleep(1000);
  const o = db.prepare('SELECT owner_id FROM projects WHERE id = ?').get(id('ref-a')) as {
    owner_id: string;
  };
  owner = o.owner_id;
  cookie = await authCookie(owner);
}, 120000);

afterAll(async () => {
  for (const d of dbs) d.close();
  await stopAll();
  await mock.close();
  rmSync(T, { recursive: true, force: true });
});

describe('scheduling', () => {
  it('re-renders a template after its owner saves a file through the API', async () => {
    await expectRender(server, L, id('ref-a'), () => put(server, cookie, id('ref-a'), '= Changed'));
  });

  it('scheduleThumbnail coalesces repeated calls into one render', async () => {
    await expectRender(server, L, id('ref-a'), async () => {
      await put(server, cookie, id('ref-a'), '= 1');
      await put(server, cookie, id('ref-a'), '= 2');
      await put(server, cookie, id('ref-a'), '= 3');
    });
  });

  it('debounces each slug separately', async () => {
    const a = id('ref-a');
    const b = id('ref-b');
    const n0a = calls(server, L, a);
    const n0b = calls(server, L, b);
    await put(server, cookie, a, '= A');
    await put(server, cookie, b, '= B');
    await waitFor(
      () => calls(server, L, a) === n0a + 1 && calls(server, L, b) === n0b + 1,
      10000,
      'both rendered',
    );
    await sleep(2500);
    expect(calls(server, L, a)).toBe(n0a + 1);
    expect(calls(server, L, b)).toBe(n0b + 1);
  });

  it('notifyProjectChanged ignores non-template projects', async () => {
    const plain = createProject(server, db, owner, { 'main.typ': '= P' });
    await expectNoRender(server, L, plain, () => put(server, cookie, plain, '= P2'));
  });

  it('creating and deleting a file also re-renders a template', async () => {
    const b = id('ref-b');
    await expectRender(server, L, b, async () => {
      const res = await request(server, 'POST', `/api/projects/${b}/files`, {
        cookie,
        json: { path: 'extra.typ', content: 'x' },
      });
      expect(res.status).toBe(201);
    });
    await expectRender(server, L, b, async () => {
      const res = await request(server, 'DELETE', `/api/projects/${b}/files/extra.typ`, { cookie });
      expect(res.status).toBe(200);
    });
  });

  it('a hidden template is not re-rendered after an edit', async () => {
    const b = id('ref-b');
    await patch(b, { isTemplate: false });
    await expectNoRender(server, L, b, () => put(server, cookie, b, '= Hidden'));
    const n0 = calls(server, L, b);
    await patch(b, { isTemplate: true });
    await waitFor(() => calls(server, L, b) === n0 + 1, 3000, 'immediate render when shown');
  });
});

describe('PATCH /api/projects/:projectId mainFile', () => {
  it("refreshes the thumbnail when a template's main file changes", async () => {
    const a = id('ref-a');
    await expectRender(server, L, a, () => patch(a, { mainFile: 'alt.typ' }));
    const list = callsFor(server, L, a);
    expect(list[list.length - 1]?.args[12]).toBe('alt.typ');
    const row = db.prepare('SELECT main_file FROM projects WHERE id = ?').get(a) as {
      main_file: string;
    };
    expect(row.main_file).toBe('alt.typ');
  });

  it('does not notify when only the name changes', async () => {
    const a = id('ref-a');
    await expectNoRender(server, L, a, () => patch(a, { name: 'Renamed again' }));
  });
});

describe('GitHub pull', () => {
  it('a GitHub pull re-renders the template', async () => {
    const gh = id('ref-gh');
    db.prepare(
      "UPDATE projects SET github_repo_full_name = 'parity-owner/parity-repo', github_branch = 'main' WHERE id = ?",
    ).run(gh);
    db.prepare("UPDATE users SET github_access_token = 'gho_parity' WHERE id = ?").run(owner);
    await expectRender(server, L, gh, async () => {
      const res = await request(server, 'POST', `/api/github/projects/${gh}/github/pull`, {
        cookie,
      });
      expect(res.status).toBe(200);
      expect(res.json()).toEqual({ ok: true, commitSha: 'c0ffee01', fileCount: 1 });
    });
    expect(readFileSync(join(projectDir(server, gh), 'main.typ'), 'utf8')).toBe('= Pulled\n');
  });
});

describe('startup', () => {
  it('templates already in the DB at start-up are registered: an edit re-renders them', async () => {
    const s1 = await startServer();
    const db1 = openDb(s1);
    const o = createUser(db1, 'Owner');
    const vis = createProject(
      s1,
      db1,
      o,
      { 'main.typ': '= V' },
      { isTemplate: true, templateSlug: 'db-visible', templateCategory: 'legal' },
    );
    const hid = createProject(
      s1,
      db1,
      o,
      { 'main.typ': '= V' },
      { isTemplate: false, templateSlug: 'db-hidden', templateCategory: 'legal' },
    );
    mkdirSync(join(s1.dataDir, 'thumbnails'), { recursive: true });
    writeFileSync(join(s1.dataDir, 'thumbnails', 'db-visible.png'), 'cached');
    db1.close();
    await s1.stop();

    const L2 = join(T, 'calls2.log');
    mkdirSync(join(T, 'b2'), { recursive: true });
    const png2 = writeFakeTypst(join(T, 'b2'), { kind: 'png' }, { argvLog: L2 });
    const s2 = await startServer({
      dataDir: s1.dataDir,
      env: { TYPST_BIN: png2, THUMBNAIL_DEBOUNCE_MS: '1500' },
    });
    dbs.push(openDb(s2));
    await sleep(1500);
    expect(readCalls(L2)).toEqual([]);
    expect(regularFiles(join(s2.dataDir, 'thumbnails'))).toContain('db-visible.png');

    const ck = await authCookie(o);
    await expectRender(s2, L2, vis, () => put(s2, ck, vis, '= V2'));
    await expectNoRender(s2, L2, hid, () => put(s2, ck, hid, '= H2'));
  });
});
