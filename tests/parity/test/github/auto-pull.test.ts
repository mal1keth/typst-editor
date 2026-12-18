import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authCookie } from '../../src/auth.js';
import { createProject, createUser, openDb, projectDir, type Db } from '../../src/db.js';
import { startGithubMock, type GithubMock } from '../../src/github-mock.js';
import { request } from '../../src/http.js';
import { startServer, stopAll, type TestServer } from '../../src/server.js';
import { TARGET } from '../../src/target.js';
import { FakeGithub, gitBlobSha, type FakeRequest } from './fake-github.js';

const TOKEN = 'gho_owner';

let mock: GithubMock;
let fake: FakeGithub;
let server: TestServer;
let db: Db;
let ownerId: string;
let ownerCookie: string;
let noTokenId: string;
let noTokenCookie: string;

beforeAll(async () => {
  mock = await startGithubMock();
  fake = new FakeGithub(mock);
  server = await startServer({ env: { GITHUB_API_URL: mock.apiUrl } });
  db = openDb(server);
  ownerId = createUser(db, 'Owner');
  noTokenId = createUser(db, 'No token');
  db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run(TOKEN, ownerId);
  ownerCookie = await authCookie(ownerId);
  noTokenCookie = await authCookie(noTokenId);
});

afterAll(async () => {
  db.close();
  await stopAll();
  await mock.close();
});

const byPath = (a: { path: string }, b: { path: string }): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitForHistory(projectId: string, n: number): Promise<void> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const row = db
      .prepare('SELECT COUNT(*) AS n FROM edit_history WHERE project_id = ?')
      .get(projectId) as { n: number };
    if (row.n >= n) return;
    if (Date.now() > deadline) throw new Error('history not written for ' + projectId);
    await sleep(25);
  }
}

function patch(p: string, hunks: string): string {
  return 'Index: ' + p + '\n' + '='.repeat(67) + '\n--- ' + p + '\t\n+++ ' + p + '\t\n' + hunks;
}

function diskText(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(dir, rel))) {
      const r = rel ? rel + '/' + name : name;
      if (statSync(join(dir, r)).isDirectory()) walk(r);
      else out[r] = readFileSync(join(dir, r), 'utf8');
    }
  };
  walk('');
  return out;
}

function lastSync(projectId: string): string | null {
  const row = db
    .prepare('SELECT github_last_sync_sha AS s FROM projects WHERE id = ?')
    .get(projectId) as { s: string | null };
  return row.s;
}

function auto(projectId: string, cookie: string) {
  return request(server, 'POST', `/api/github/projects/${projectId}/github/auto-pull`, { cookie });
}

function checkAuth(reqs: FakeRequest[]): void {
  for (const r of reqs) {
    expect(r.headers.authorization).toMatch(new RegExp('^(token|bearer) ' + TOKEN + '$', 'i'));
    expect(r.headers['user-agent']).toBeTruthy();
  }
}

interface HistoryItem {
  groupId: string;
  userId: string;
  source: string;
  summary: string;
  changedFiles: { path: string; diffType: string }[];
}

describe('POST /api/github/projects/:id/github/auto-pull', () => {
  it('reports why it did not pull', async () => {
    const unlinked = createProject(server, db, ownerId, { 'main.typ': 'x\n' }, { name: 'Unlinked' });
    let res = await auto(unlinked, ownerCookie);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ pulled: false, reason: 'not-linked' });
    const unlinkedNoToken = createProject(server, db, noTokenId, { 'main.typ': 'x\n' }, { name: 'UnlinkedNT' });
    res = await auto(unlinkedNoToken, noTokenCookie);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ pulled: false, reason: 'not-linked' });

    fake.addRepo('octo/sync');
    const noToken = createProject(server, db, noTokenId, { 'main.typ': 'x\n' }, {
      name: 'NoToken',
      githubRepoFullName: 'octo/sync',
      githubBranch: 'main',
    });
    res = await auto(noToken, noTokenCookie);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ pulled: false, reason: 'no-github-token' });

    const c = fake.commit('octo/sync', 'main', { 'main.typ': 'm\n' });
    const P = createProject(server, db, ownerId, { 'main.typ': 'local\n' }, {
      name: 'InSync',
      githubRepoFullName: 'octo/sync',
      githubBranch: 'main',
      githubLastSyncSha: c,
    });
    const start = fake.log.length;
    res = await auto(P, ownerCookie);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ pulled: false, reason: 'in-sync' });
    const logged = fake.log.slice(start);
    checkAuth(logged);
    expect(logged.some((r) => /\/git\/(trees|blobs)\//.test(r.path))).toBe(false);
    expect(diskText(projectDir(server, P))['main.typ']).toBe('local\n');
  });

  it('a never-synced project gets a full import', async () => {
    fake.addRepo('octo/fresh');
    const c1 = fake.commit('octo/fresh', 'main', { 'main.typ': '= Fresh\n', 'notes.md': 'n\n' });
    const P = createProject(server, db, ownerId, { 'main.typ': 'old\n', 'stale.typ': 's\n' }, {
      name: 'Fresh',
      githubRepoFullName: 'octo/fresh',
      githubBranch: 'main',
    });
    const start = fake.log.length;
    const res = await auto(P, ownerCookie);
    expect(res.status).toBe(200);
    if (TARGET === 'rust') {
      // D-411.4: a never-synced project is not imported over; the user pulls from the panel.
      expect(res.json()).toEqual({ pulled: false, reason: 'never-synced' });
      expect(fake.log.slice(start)).toEqual([]);
      expect(diskText(projectDir(server, P))).toEqual({ 'main.typ': 'old\n', 'stale.typ': 's\n' });
      expect(lastSync(P)).toBeNull();
      await sleep(500);
      const n = db.prepare('SELECT COUNT(*) AS n FROM edit_history WHERE project_id = ?').get(P) as {
        n: number;
      };
      expect(n.n).toBe(0);
      return;
    }
    checkAuth(fake.log.slice(start));
    expect(res.json()).toEqual({ pulled: true, commitSha: c1, fileCount: 2 });
    expect(diskText(projectDir(server, P))).toEqual({ 'main.typ': '= Fresh\n', 'notes.md': 'n\n' });
    expect(lastSync(P)).toBe(c1);

    await waitForHistory(P, 1);
    const hist = await request(server, 'GET', `/api/projects/${P}/history`, { cookie: ownerCookie });
    expect(hist.status).toBe(200);
    const items = hist.json<HistoryItem[]>();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      source: 'github_pull',
      summary: 'Auto-pulled 2 changed files from GitHub',
      userId: ownerId,
    });
    expect([...items[0].changedFiles].sort(byPath)).toEqual([
      { path: 'main.typ', diffType: 'create' },
      { path: 'notes.md', diffType: 'create' },
    ]);
  });

  it('pulls only remote changes and keeps local edits to other files', async () => {
    fake.addRepo('octo/inc');
    const c1 = fake.commit('octo/inc', 'main', {
      'main.typ': '= Local\n',
      'notes.md': 'n1\n',
      'old.typ': 'old\n',
      'keep.typ': 'keep\n',
    });
    const c2 = fake.commit('octo/inc', 'main', {
      'main.typ': '= Remote v2\n',
      'notes.md': 'n1\n',
      'keep.typ': 'keep\n',
      'chapters/two.typ': 'two\n',
    });
    const P = createProject(
      server,
      db,
      ownerId,
      {
        'main.typ': '= Local\n',
        'notes.md': 'n1 local edit\n',
        'old.typ': 'old\n',
        'keep.typ': 'keep\n',
        'scratch.typ': 'local only\n',
      },
      { name: 'Inc', githubRepoFullName: 'octo/inc', githubBranch: 'main', githubLastSyncSha: c1 },
    );
    const start = fake.log.length;
    const res = await auto(P, ownerCookie);
    const logged = fake.log.slice(start);
    checkAuth(logged);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ pulled: true, commitSha: c2, fileCount: 3 });
    expect(diskText(projectDir(server, P))).toEqual({
      'chapters/two.typ': 'two\n',
      'keep.typ': 'keep\n',
      'main.typ': '= Remote v2\n',
      'notes.md': 'n1 local edit\n',
      // D-411.1: files that exist only here are kept on Rust; Node's orphan sweep removes them.
      ...(TARGET === 'rust' ? { 'scratch.typ': 'local only\n' } : {}),
    });

    for (const sha of [c2, c1]) {
      const hit = logged.filter(
        (r) => r.method === 'GET' && r.path.split('?')[0].endsWith('/git/trees/' + sha),
      );
      expect(hit.length).toBeGreaterThan(0);
      for (const r of hit) expect(r.query.get('recursive')).not.toBeNull();
    }
    const blobGets = logged
      .filter((r) => r.method === 'GET' && /\/git\/blobs\//.test(r.path))
      .map((r) => r.path.split('?')[0].split('/').pop());
    expect(blobGets).toHaveLength(2);
    expect([...blobGets].sort()).toEqual([gitBlobSha('= Remote v2\n'), gitBlobSha('two\n')].sort());
    expect(lastSync(P)).toBe(c2);

    await waitForHistory(P, 1);
    const hist = await request(server, 'GET', `/api/projects/${P}/history`, { cookie: ownerCookie });
    expect(hist.status).toBe(200);
    const items = hist.json<HistoryItem[]>();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      source: 'github_pull',
      summary: 'Auto-pulled 3 changed files from GitHub',
      userId: ownerId,
    });
    expect([...items[0].changedFiles].sort(byPath)).toEqual([
      { path: 'chapters/two.typ', diffType: 'create' },
      { path: 'main.typ', diffType: 'modify' },
      { path: 'old.typ', diffType: 'delete' },
    ]);

    const grp = await request(
      server,
      'GET',
      `/api/projects/${P}/history/group/${items[0].groupId}`,
      { cookie: ownerCookie },
    );
    expect(grp.status).toBe(200);
    const entries = grp.json<{ entries: { filePath: string; diffType: string; unifiedDiff: string }[] }>().entries;
    expect(entries).toEqual([
      {
        filePath: 'chapters/two.typ',
        diffType: 'create',
        unifiedDiff: patch('chapters/two.typ', '@@ -0,0 +1,1 @@\n+two\n'),
      },
      {
        filePath: 'main.typ',
        diffType: 'modify',
        unifiedDiff: patch('main.typ', '@@ -1,1 +1,1 @@\n-= Local\n+= Remote v2\n'),
      },
      {
        filePath: 'old.typ',
        diffType: 'delete',
        unifiedDiff: patch('old.typ', '@@ -1,1 +0,0 @@\n-old\n'),
      },
    ]);
  });

  it('GitHub errors are reported in the body', async () => {
    fake.addRepo('octo/err');
    fake.commit('octo/err', 'main', { 'main.typ': 'e\n' });
    const zero = '0'.repeat(40);
    const P = createProject(server, db, ownerId, { 'main.typ': 'mine\n' }, {
      name: 'Err',
      githubRepoFullName: 'octo/err',
      githubBranch: 'main',
      githubLastSyncSha: zero,
    });
    const start = fake.log.length;
    try {
      fake.failOn('GET', /\/git\/ref\//, 404, 'Branch not found');
      let res = await auto(P, ownerCookie);
      expect(res.status).toBe(200);
      expect(res.json()).toEqual({ pulled: false, reason: 'error', error: 'Branch not found - https://docs.github.com/rest' });
      fake.clearFailures();

      fake.failOn('GET', /\/git\/trees\//, 404, 'Tree gone');
      res = await auto(P, ownerCookie);
      expect(res.status).toBe(200);
      expect(res.json()).toEqual({ pulled: false, reason: 'error', error: 'Tree gone - https://docs.github.com/rest' });
    } finally {
      fake.clearFailures();
    }
    checkAuth(fake.log.slice(start));
    expect(lastSync(P)).toBe(zero);
    expect(diskText(projectDir(server, P))['main.typ']).toBe('mine\n');
  });
});
