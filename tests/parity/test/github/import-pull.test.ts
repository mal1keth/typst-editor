import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { authCookie } from '../../src/auth.js';
import { addCollaborator, createProject, createUser, openDb, projectDir, type Db } from '../../src/db.js';
import { startGithubMock, type GithubMock } from '../../src/github-mock.js';
import { request } from '../../src/http.js';
import { startServer, type TestServer } from '../../src/server.js';
import { checkAuth, decodedRef, FakeGithub, type FakeRequest, importsDone } from "./fake-github.js";
import { filesUnder, sleep } from "../../src/util.js";
import { waitForHistory, patch } from "../../src/history.js";

const PNG10 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const OWNER_TOKEN = 'gho_owner';
const WRITER_TOKEN = 'gho_writer';

const byPath = (a: { path: string }, b: { path: string }): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

let mock: GithubMock;
let fake: FakeGithub;
let server: TestServer;
let db: Db;
let O: string;
let W: string;
let N: string;
let oCookie: string;
let wCookie: string;
let nCookie: string;

beforeAll(async () => {
  mock = await startGithubMock();
  fake = new FakeGithub(mock);
  server = await startServer({ env: { GITHUB_API_URL: mock.apiUrl } });
  db = openDb(server);
  O = createUser(db, 'Owner');
  W = createUser(db, 'Writer');
  N = createUser(db, 'No token');
  db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run(OWNER_TOKEN, O);
  db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run(WRITER_TOKEN, W);
  oCookie = await authCookie(O);
  wCookie = await authCookie(W);
  nCookie = await authCookie(N);
});

const diskFiles = (dir: string): Record<string, Buffer> =>
  Object.fromEntries(filesUnder(dir).map((f) => [relative(dir, f), readFileSync(f)]));

const blobGets = (reqs: FakeRequest[]): FakeRequest[] =>
  reqs.filter((r) => r.method === 'GET' && /\/git\/blobs\//.test(r.path));

const treeGet = (reqs: FakeRequest[], sha: string): FakeRequest | undefined =>
  reqs.find((r) => r.method === 'GET' && r.path.split('?')[0].endsWith('/git/trees/' + sha));

function projectCount(userId: string): number {
  return (
    db.prepare('SELECT COUNT(*) AS n FROM projects WHERE owner_id = ?').get(userId) as {
      n: number;
    }
  ).n;
}

interface ImportBody {
  ok: boolean;
  projectId: string;
  projectName: string;
  fileCount: number;
  typFileCount: number;
  mainFile: string;
}

/** Starts an import and waits for its end. */
async function doImport(cookie: string, json: unknown) {
  const res = await request(server, 'POST', '/api/github/import', { cookie, json });
  if (res.status === 202) expect(await importsDone(server, cookie)).toEqual([]);
  return res;
}

function doPull(cookie: string, projectId: string) {
  return request(server, 'POST', `/api/github/projects/${projectId}/github/pull`, { cookie });
}

describe('import', () => {
  it('imports the default branch as a new project', async () => {
    fake.addRepo('octo/paper');
    const c1 = fake.commit('octo/paper', 'main', {
      'main.typ': '= Paper\n',
      'chapters/intro.typ': 'intro\n',
      'refs.bib': '@book{x}\n',
      'img/logo.png': PNG10,
    });
    const start = fake.log.length;
    const res = await doImport(oCookie, { repoFullName: 'octo/paper' });
    expect(res.status).toBe(202);
    expect(res.json()).toEqual({
      ok: true,
      projectId: expect.any(String),
      projectName: 'paper',
      fileCount: 4,
      typFileCount: 2,
      mainFile: 'main.typ',
    });
    const body = res.json<ImportBody>();
    const id = body.projectId;
    expect(id).toMatch(/^[A-Za-z0-9_-]{21}$/);

    expect(
      db
        .prepare(
          'SELECT name, owner_id, main_file, github_repo_full_name, github_branch, github_last_sync_sha FROM projects WHERE id = ?',
        )
        .get(id),
    ).toEqual({
      name: 'paper',
      owner_id: O,
      main_file: 'main.typ',
      github_repo_full_name: 'octo/paper',
      github_branch: 'main',
      github_last_sync_sha: c1,
    });

    const files = diskFiles(projectDir(server, id));
    expect(Object.keys(files).sort()).toEqual([
      'chapters/intro.typ',
      'img/logo.png',
      'main.typ',
      'refs.bib',
    ]);
    expect(files['main.typ']).toEqual(Buffer.from('= Paper\n'));
    expect(files['chapters/intro.typ']).toEqual(Buffer.from('intro\n'));
    expect(files['refs.bib']).toEqual(Buffer.from('@book{x}\n'));
    expect(files['img/logo.png']).toEqual(PNG10);

    expect(
      db
        .prepare('SELECT path, is_directory FROM project_files WHERE project_id = ? ORDER BY path')
        .all(id),
    ).toEqual([
      { path: 'chapters', is_directory: 1 },
      { path: 'chapters/intro.typ', is_directory: 0 },
      { path: 'img', is_directory: 1 },
      { path: 'img/logo.png', is_directory: 0 },
      { path: 'main.typ', is_directory: 0 },
      { path: 'refs.bib', is_directory: 0 },
    ]);

    await sleep(2500);
    expect(
      (
        db.prepare('SELECT COUNT(*) AS n FROM edit_history WHERE project_id = ?').get(id) as {
          n: number;
        }
      ).n,
    ).toBe(0);

    const logged = fake.log.slice(start);
    checkAuth(logged, OWNER_TOKEN);
    expect(
      logged.some((r) => r.method === 'GET' && /\/repos\/octo\/paper$/.test(r.path.split('?')[0])),
    ).toBe(true);
    expect(logged.some((r) => r.method === 'GET' && decodedRef(r.path) === 'heads/main')).toBe(
      true,
    );
    expect(treeGet(logged, c1)?.query.get('recursive')).not.toBeNull();
    expect(treeGet(logged, c1)).toBeDefined();
    expect(blobGets(logged)).toHaveLength(4);
  });

  it('uses the given branch and name', async () => {
    fake.addRepo('octo/multi');
    fake.commit('octo/multi', 'main', { 'main.typ': 'm\n' });
    const cDev = fake.commit('octo/multi', 'dev', { 'main.typ': 'dev\n' });
    const start = fake.log.length;
    const res = await doImport(oCookie, {
      repoFullName: 'octo/multi',
      branch: 'dev',
      projectName: 'My Import',
    });
    expect(res.status).toBe(202);
    expect(res.json()).toEqual({
      ok: true,
      projectId: expect.any(String),
      projectName: 'My Import',
      fileCount: 1,
      typFileCount: 1,
      mainFile: 'main.typ',
    });
    const id = res.json<ImportBody>().projectId;
    const row = db
      .prepare('SELECT name, github_branch, github_last_sync_sha FROM projects WHERE id = ?')
      .get(id);
    expect(row).toEqual({ name: 'My Import', github_branch: 'dev', github_last_sync_sha: cDev });
    expect(readFileSync(join(projectDir(server, id), 'main.typ'), 'utf8')).toBe('dev\n');
    checkAuth(fake.log.slice(start), OWNER_TOKEN);
  });

  it('chooses the main file', async () => {
    fake.addRepo('octo/nomain');
    fake.commit('octo/nomain', 'main', {
      'z.typ': 'z\n',
      'chapters/a.typ': 'a\n',
      'README.md': 'r\n',
    });
    fake.addRepo('octo/notyp');
    fake.commit('octo/notyp', 'main', { 'README.md': 'r\n' });
    fake.addRepo('octo/upper');
    fake.commit('octo/upper', 'main', { 'UPPER.TYP': 'u\n' });

    const start = fake.log.length;
    const r1 = await doImport(oCookie, { repoFullName: 'octo/nomain' });
    expect(r1.status).toBe(202);
    expect(r1.json()).toEqual({
      ok: true,
      projectId: expect.any(String),
      projectName: 'nomain',
      fileCount: 3,
      typFileCount: 2,
      mainFile: 'chapters/a.typ',
    });

    const r2 = await doImport(oCookie, { repoFullName: 'octo/notyp' });
    expect(r2.status).toBe(202);
    expect(r2.json()).toEqual({
      ok: true,
      projectId: expect.any(String),
      projectName: 'notyp',
      fileCount: 1,
      typFileCount: 0,
      mainFile: 'main.typ',
    });

    const r3 = await doImport(oCookie, { repoFullName: 'octo/upper' });
    expect(r3.status).toBe(202);
    expect(r3.json()).toEqual({
      ok: true,
      projectId: expect.any(String),
      projectName: 'upper',
      fileCount: 1,
      typFileCount: 0,
      mainFile: 'main.typ',
    });
    checkAuth(fake.log.slice(start), OWNER_TOKEN);
  });

  it('rejects bad requests', async () => {
    const start = fake.log.length;
    const oBefore = projectCount(O);
    const nBefore = projectCount(N);

    const a = await doImport(oCookie, {});
    expect(a.status).toBe(400);
    expect(a.json()).toEqual({ error: 'Repository full name is required' });

    const b = await doImport(nCookie, {});
    expect(b.status).toBe(400);
    expect(b.json()).toEqual({ error: 'Repository full name is required' });

    const c = await doImport(nCookie, { repoFullName: 'octo/paper' });
    expect(c.status).toBe(400);
    expect(c.json()).toEqual({ error: 'GitHub not connected' });

    const d = await doImport(oCookie, { repoFullName: 'octo/missing' });
    expect(d.status).toBe(403);
    expect(d.json()).toEqual({ error: 'Cannot access repository' });

    expect(projectCount(O)).toBe(oBefore);
    expect(projectCount(N)).toBe(nBefore);
    checkAuth(fake.log.slice(start), OWNER_TOKEN);
  });
});

describe('imports', () => {
  it('shows a failed import with its error until it is dismissed or the next one starts', async () => {
    fake.addRepo('octo/fails');
    fake.commit('octo/fails', 'main', { 'main.typ': 'x\n' });
    const before = projectCount(O);
    const start = () => request(server, 'POST', '/api/github/import', { cookie: oCookie, json: { repoFullName: 'octo/fails', projectName: 'N' } });
    const list = async (cookie = oCookie) => (await request(server, 'GET', '/api/github/imports', { cookie })).json<object[]>();
    fake.failOn('GET', /\/git\/blobs\//, 500, 'boom');
    try {
      const id = (await start()).json<ImportBody>().projectId;
      expect(await importsDone(server, oCookie)).toEqual([expect.stringContaining('boom')]);
      expect(await list()).toEqual([{ id, name: 'N', repo: 'octo/fails', error: expect.any(String) }]);
      expect(await list(wCookie)).toEqual([]);
      expect(projectCount(O)).toBe(before);
      const dismiss = (cookie: string) => request(server, 'DELETE', `/api/github/imports/${id}`, { cookie });
      await dismiss(wCookie);
      expect(await list()).toHaveLength(1);
      expect((await dismiss(oCookie)).json()).toEqual({ ok: true });
      expect(await list()).toEqual([]);
      await start();
      await importsDone(server, oCookie);
    } finally {
      fake.clearFailures();
    }
    expect((await start()).status).toBe(202);
    expect(await importsDone(server, oCookie)).toEqual([]);
    expect(projectCount(O)).toBe(before + 1);
    expect((await request(server, 'GET', '/api/github/imports')).status).toBe(401);
  });
});

describe('pull', () => {
  let c1: string;
  let P2: string;

  it('replaces the files with the remote tree and records history', async () => {
    fake.addRepo('octo/pull');
    c1 = fake.commit('octo/pull', 'main', {
      'main.typ': '= Remote\n',
      'refs.bib': '@book{x}\n',
      'img/logo.png': PNG10,
    });
    const P = createProject(
      server,
      db,
      O,
      { 'main.typ': '= Local\n', 'local-only.typ': 'mine\n' },
      { name: 'Pull', githubRepoFullName: 'octo/pull', githubBranch: 'main' },
    );
    const start = fake.log.length;
    const res = await doPull(oCookie, P);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true, commitSha: c1, fileCount: 3 });

    const files = diskFiles(projectDir(server, P));
    expect(Object.keys(files).sort()).toEqual(['img/logo.png', 'main.typ', 'refs.bib']);
    expect(files['main.typ']).toEqual(Buffer.from('= Remote\n'));
    expect(files['refs.bib']).toEqual(Buffer.from('@book{x}\n'));
    expect(files['img/logo.png']).toEqual(PNG10);

    const row = db
      .prepare('SELECT github_last_sync_sha, updated_at FROM projects WHERE id = ?')
      .get(P) as { github_last_sync_sha: string; updated_at: string };
    expect(row.github_last_sync_sha).toBe(c1);
    expect(row.updated_at).toMatch(ISO_TS);

    const logged = fake.log.slice(start);
    checkAuth(logged, OWNER_TOKEN);
    expect(logged.some((r) => r.method === 'GET' && decodedRef(r.path) === 'heads/main')).toBe(
      true,
    );
    expect(treeGet(logged, c1)).toBeDefined();
    expect(treeGet(logged, c1)?.query.get('recursive')).not.toBeNull();
    expect(blobGets(logged)).toHaveLength(3);

    await waitForHistory(db, P, 1);
    const hist = await request(server, 'GET', `/api/projects/${P}/history`, { cookie: oCookie });
    expect(hist.status).toBe(200);
    const groups = hist.json<
      Array<{
        groupId: string;
        userId: string;
        displayName: string;
        source: string;
        summary: string;
        changedFiles: Array<{ path: string; diffType: string }>;
      }>
    >();
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      source: 'github_pull',
      summary: 'Pulled 3 changed files from GitHub',
      userId: O,
      displayName: 'Owner',
    });
    // D-511: what the pull replaced and removed, too.
    expect([...groups[0].changedFiles].sort(byPath)).toEqual([
      { path: 'local-only.typ', diffType: 'delete' },
      { path: 'main.typ', diffType: 'modify' },
      { path: 'refs.bib', diffType: 'create' },
    ]);

    const detail = await request(
      server,
      'GET',
      `/api/projects/${P}/history/group/${groups[0].groupId}`,
      { cookie: oCookie },
    );
    expect(detail.status).toBe(200);
    expect(detail.json<{ entries: unknown[] }>().entries).toMatchObject([
      {
        filePath: 'local-only.typ',
        diffType: 'delete',
        unifiedDiff: patch('local-only.typ', '@@ -1,1 +0,0 @@\n-mine\n'), tooLarge: false,
      },
      {
        filePath: 'main.typ',
        diffType: 'modify',
        unifiedDiff: patch('main.typ', '@@ -1,1 +1,1 @@\n-= Local\n+= Remote\n'), tooLarge: false,
      },
      {
        filePath: 'refs.bib',
        diffType: 'create',
        unifiedDiff: patch('refs.bib', '@@ -0,0 +1,1 @@\n+@book{x}\n'), tooLarge: false,
      },
    ]);
  });

  it('uses the caller token', async () => {
    P2 = createProject(
      server,
      db,
      O,
      {},
      { name: 'P2', githubRepoFullName: 'octo/pull', githubBranch: 'main' },
    );
    addCollaborator(db, P2, W, 'write');
    const start = fake.log.length;
    const res = await doPull(wCookie, P2);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true, commitSha: c1, fileCount: 3 });
    const logged = fake.log.slice(start);
    expect(logged.length).toBeGreaterThan(0);
    checkAuth(logged, WRITER_TOKEN);

    addCollaborator(db, P2, N, 'write');
    const res2 = await doPull(nCookie, P2);
    expect(res2.status).toBe(400);
    expect(res2.json()).toEqual({ error: 'GitHub not connected' });
  });

  it('refuses an unlinked project', async () => {
    const P = createProject(server, db, O, { 'main.typ': 'x\n' }, { name: 'Unlinked' });
    const start = fake.log.length;
    const res = await doPull(oCookie, P);
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: 'Project not linked to GitHub' });
    expect(fake.log.slice(start)).toHaveLength(0);

    // the link check comes before the token check
    addCollaborator(db, P, N, 'write');
    const res2 = await doPull(nCookie, P);
    expect(res2.status).toBe(400);
    expect(res2.json()).toEqual({ error: 'Project not linked to GitHub' });
    expect(fake.log.slice(start)).toHaveLength(0);
  });

  it('a missing branch means main; branch names may contain a slash', async () => {
    const P3 = createProject(
      server,
      db,
      O,
      {},
      { name: 'P3', githubRepoFullName: 'octo/pull', githubBranch: 'main' },
    );
    db.prepare('UPDATE projects SET github_branch = NULL WHERE id = ?').run(P3);
    let start = fake.log.length;
    const res = await doPull(oCookie, P3);
    expect(res.status).toBe(200);
    expect(
      fake.log
        .slice(start)
        .some((r) => r.method === 'GET' && decodedRef(r.path) === 'heads/main'),
    ).toBe(true);
    checkAuth(fake.log.slice(start), OWNER_TOKEN);

    fake.addRepo('octo/slash');
    const cs = fake.commit('octo/slash', 'feature/x', { 'main.typ': 'x\n' });
    const P4 = createProject(
      server,
      db,
      O,
      {},
      { name: 'P4', githubRepoFullName: 'octo/slash', githubBranch: 'feature/x' },
    );
    start = fake.log.length;
    const res2 = await doPull(oCookie, P4);
    expect(res2.status).toBe(200);
    expect(res2.json()).toEqual({ ok: true, commitSha: cs, fileCount: 1 });
    expect(
      fake.log
        .slice(start)
        .some((r) => r.method === 'GET' && decodedRef(r.path) === 'heads/feature/x'),
    ).toBe(true);
    checkAuth(fake.log.slice(start), OWNER_TOKEN);
  });
});
