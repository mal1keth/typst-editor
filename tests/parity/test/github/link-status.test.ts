import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authCookie } from '../../src/auth.js';
import { addCollaborator, createProject, createUser, openDb, type Db } from '../../src/db.js';
import { startGithubMock, type GithubMock } from '../../src/github-mock.js';
import { request } from '../../src/http.js';
import { startServer, stopAll, type TestServer } from '../../src/server.js';
import { FakeGithub, decodedRef, type FakeRequest } from './fake-github.js';

const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let mock: GithubMock;
let fake: FakeGithub;
let server: TestServer;
let db: Db;
let O: string;
let N: string;
let Rd: string;
let oCookie: string;
let nCookie: string;
let rdCookie: string;

beforeAll(async () => {
  mock = await startGithubMock();
  fake = new FakeGithub(mock);
  server = await startServer({ env: { GITHUB_API_URL: mock.apiUrl } });
  db = openDb(server);
  O = createUser(db, 'Owner');
  N = createUser(db, 'No token');
  Rd = createUser(db, 'Reader');
  db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run('gho_owner', O);
  db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run('gho_reader', Rd);
  oCookie = await authCookie(O);
  nCookie = await authCookie(N);
  rdCookie = await authCookie(Rd);
});

afterAll(async () => {
  db.close();
  await stopAll();
  await mock.close();
});

function checkAuth(reqs: FakeRequest[], token: string): void {
  for (const r of reqs) {
    expect(r.headers.authorization).toMatch(new RegExp('^(token|bearer) ' + token + '$', 'i'));
    expect(r.headers['user-agent']).toBeTruthy();
  }
}

interface Row {
  github_repo_full_name: string | null;
  github_branch: string | null;
  github_last_sync_sha: string | null;
  updated_at: string;
}
function row(p: string): Row {
  return db
    .prepare(
      'SELECT github_repo_full_name, github_branch, github_last_sync_sha, updated_at FROM projects WHERE id = ?'
    )
    .get(p) as Row;
}

describe('link', () => {
  let P: string;

  it('links a repository the caller can read', async () => {
    fake.addRepo('octo/paper');
    P = createProject(server, db, O, { 'main.typ': 'x' }, { name: 'L' });

    let start = fake.log.length;
    let res = await request(server, 'POST', `/api/github/projects/${P}/github/link`, {
      cookie: oCookie,
      json: { repoFullName: 'octo/paper' },
    });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true, repoFullName: 'octo/paper', branch: 'main' });
    const r = row(P);
    expect(r.github_repo_full_name).toBe('octo/paper');
    expect(r.github_branch).toBe('main');
    expect(r.updated_at).toMatch(ISO_TS);
    let logged = fake.log.slice(start);
    checkAuth(logged, 'gho_owner');
    expect(logged.some((q) => q.method === 'GET' && /\/repos\/octo\/paper$/.test(q.path))).toBe(true);
    expect(logged.some((q) => q.path.includes('/git/'))).toBe(false);

    start = fake.log.length;
    res = await request(server, 'POST', `/api/github/projects/${P}/github/link`, {
      cookie: oCookie,
      json: { repoFullName: 'octo/paper', branch: 'dev' },
    });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true, repoFullName: 'octo/paper', branch: 'dev' });
    expect(row(P).github_branch).toBe('dev');
    logged = fake.log.slice(start);
    checkAuth(logged, 'gho_owner');
    expect(logged.some((q) => q.path.includes('/git/'))).toBe(false);
  });

  it('a repository the caller cannot read is 403', async () => {
    const start = fake.log.length;
    const res = await request(server, 'POST', `/api/github/projects/${P}/github/link`, {
      cookie: oCookie,
      json: { repoFullName: 'octo/missing' },
    });
    expect(res.status).toBe(403);
    expect(res.json()).toEqual({ error: 'Cannot access repository' });
    const r = row(P);
    expect(r.github_repo_full_name).toBe('octo/paper');
    expect(r.github_branch).toBe('dev');
    checkAuth(fake.log.slice(start), 'gho_owner');
  });

  it('no token is 400', async () => {
    const P2 = createProject(server, db, N, { 'main.typ': 'x' }, { name: 'L2' });
    const start = fake.log.length;
    const res = await request(server, 'POST', `/api/github/projects/${P2}/github/link`, {
      cookie: nCookie,
      json: { repoFullName: 'octo/paper' },
    });
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: 'GitHub not connected' });
    expect(fake.log.slice(start)).toEqual([]);
  });
});

describe('unlink', () => {
  it('clears the link without calling GitHub', async () => {
    const P3 = createProject(server, db, N, {}, {
      name: 'U',
      githubRepoFullName: 'octo/paper',
      githubBranch: 'main',
      githubLastSyncSha: 'a'.repeat(40),
    });
    const start = fake.log.length;
    const res = await request(server, 'POST', `/api/github/projects/${P3}/github/unlink`, {
      cookie: nCookie,
    });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    const r = row(P3);
    expect(r.github_repo_full_name).toBeNull();
    expect(r.github_branch).toBeNull();
    expect(r.github_last_sync_sha).toBeNull();
    expect(r.updated_at).toMatch(ISO_TS);
    expect(fake.log.slice(start)).toEqual([]);
  });
});

describe('status', () => {
  let c0: string;
  let c1: string;

  beforeAll(() => {
    fake.addRepo('octo/status');
    c0 = fake.commit('octo/status', 'main', { 'main.typ': 'v0\n' });
    c1 = fake.commit('octo/status', 'main', { 'main.typ': 'v1\n' });
  });

  const statusPath = (p: string): string => `/api/github/projects/${p}/github/status`;
  const noGitObjects = (reqs: FakeRequest[]): void => {
    for (const q of reqs) expect(q.path).not.toMatch(/\/git\/(trees|blobs|commits)\//);
  };
  const refReads = (reqs: FakeRequest[]): FakeRequest[] =>
    reqs.filter((q) => q.method === 'GET' && decodedRef(q.path) === 'heads/main');

  let inSync: string;

  it('an unlinked project reports linked false', async () => {
    const P = createProject(server, db, N, {}, { name: 'S0' });
    const start = fake.log.length;
    const res = await request(server, 'GET', statusPath(P), { cookie: nCookie });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ linked: false });
    expect(fake.log.slice(start)).toEqual([]);
  });

  it('in sync, behind and never synced', async () => {
    const base = { githubRepoFullName: 'octo/status', githubBranch: 'main' };
    inSync = createProject(server, db, O, {}, { name: 'S1', ...base, githubLastSyncSha: c1 });
    const behind = createProject(server, db, O, {}, { name: 'S2', ...base, githubLastSyncSha: c0 });
    const never = createProject(server, db, O, {}, { name: 'S3', ...base });
    const cases: Array<[string, string | null, boolean]> = [
      [inSync, c1, true],
      [behind, c0, false],
      [never, null, false],
    ];
    for (const [p, localSha, ok] of cases) {
      const start = fake.log.length;
      const res = await request(server, 'GET', statusPath(p), { cookie: oCookie });
      expect(res.status).toBe(200);
      expect(res.json()).toEqual({
        linked: true,
        repoFullName: 'octo/status',
        branch: 'main',
        localSha,
        remoteSha: c1,
        inSync: ok,
      });
      const logged = fake.log.slice(start);
      checkAuth(logged, 'gho_owner');
      expect(refReads(logged).length).toBeGreaterThan(0);
      noGitObjects(logged);
    }
  });

  it('a project without a branch reads main', async () => {
    db.prepare('UPDATE projects SET github_branch = NULL WHERE id = ?').run(inSync);
    const start = fake.log.length;
    const res = await request(server, 'GET', statusPath(inSync), { cookie: oCookie });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({
      linked: true,
      repoFullName: 'octo/status',
      branch: 'main',
      localSha: c1,
      remoteSha: c1,
      inSync: true,
    });
    const logged = fake.log.slice(start);
    checkAuth(logged, 'gho_owner');
    expect(refReads(logged).length).toBeGreaterThan(0);
    noGitObjects(logged);
  });

  it('an unreachable repository is reported in the body', async () => {
    const start = fake.log.length;
    fake.failOn('GET', /\/git\/ref\//, 404, 'Not Found');
    try {
      const res = await request(server, 'GET', statusPath(inSync), { cookie: oCookie });
      expect(res.status).toBe(200);
      expect(res.json()).toEqual({
        linked: true,
        repoFullName: 'octo/status',
        branch: 'main',
        error: 'Cannot reach repository',
      });
      checkAuth(fake.log.slice(start), 'gho_owner');
    } finally {
      fake.clearFailures();
    }
  });

  it('status uses the caller own token', async () => {
    addCollaborator(db, inSync, Rd, 'read');
    let start = fake.log.length;
    let res = await request(server, 'GET', statusPath(inSync), { cookie: rdCookie });
    expect(res.status).toBe(200);
    expect((res.json() as { inSync: boolean }).inSync).toBe(true);
    const logged = fake.log.slice(start);
    expect(logged.length).toBeGreaterThan(0);
    checkAuth(logged, 'gho_reader');

    addCollaborator(db, inSync, N, 'read');
    start = fake.log.length;
    res = await request(server, 'GET', statusPath(inSync), { cookie: nCookie });
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: 'GitHub not connected' });
    expect(fake.log.slice(start)).toEqual([]);
  });
});
