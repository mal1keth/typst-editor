import { beforeAll, describe, expect, it } from 'vitest';
import { authCookie } from '../../src/auth.js';
import { createProject, createUser, openDb, type Db } from '../../src/db.js';
import { startGithubMock, type GithubMock } from '../../src/github-mock.js';
import { request } from '../../src/http.js';
import { startServer, type TestServer } from '../../src/server.js';
import { checkAuth, decodedRef, FakeGithub } from "./fake-github.js";

const TOKEN = 'gho_owner';
const PNG10 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

let mock: GithubMock;
let fake: FakeGithub;
let server: TestServer;
let db: Db;
let owner: string;
let ownerCookie: string;
let noTokenCookie: string;

beforeAll(async () => {
  mock = await startGithubMock();
  fake = new FakeGithub(mock);
  server = await startServer({ env: { GITHUB_API_URL: mock.apiUrl } });
  db = openDb(server);
  const o = (owner = createUser(db, 'Owner'));
  const n = createUser(db, 'NoToken');
  db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run(TOKEN, o);
  ownerCookie = await authCookie(o);
  noTokenCookie = await authCookie(n);
});

describe('GET /api/github/repos', () => {
  it('lists the caller repositories', async () => {
    fake.userRepos = [
      { id: 1, name: 'paper', full_name: 'octo/paper', owner: { login: 'octo', id: 9 }, private: false, default_branch: 'main', description: 'x' },
      { id: 2, name: 'secret', full_name: 'octo/secret', owner: { login: 'octo' }, private: true, default_branch: 'trunk' },
    ];
    const start = fake.log.length;
    const res = await request(server, 'GET', '/api/github/repos', { cookie: ownerCookie });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual([
      { fullName: 'octo/paper', name: 'paper', owner: 'octo', private: false, defaultBranch: 'main' },
      { fullName: 'octo/secret', name: 'secret', owner: 'octo', private: true, defaultBranch: 'trunk' },
    ]);
    const logged = fake.log.slice(start);
    checkAuth(logged, TOKEN);
    expect(
      logged.some(
        (r) =>
          r.method === 'GET' &&
          /\/user\/repos$/.test(r.path) &&
          r.query.get('sort') === 'updated' &&
          r.query.get('per_page') === '100' &&
          r.query.get('page') === '1',
      ),
    ).toBe(true);
  });

  it('an empty list', async () => {
    fake.userRepos = [];
    const start = fake.log.length;
    const res = await request(server, 'GET', '/api/github/repos', { cookie: ownerCookie });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual([]);
    checkAuth(fake.log.slice(start), TOKEN);
  });

  it('gives out a long list in pages of 100', async () => {
    fake.userRepos = Array.from({ length: 151 }, (_, i) => ({ full_name: `octo/r${i}`, name: `r${i}`, owner: { login: 'octo' } }));
    const names = async (query: string) =>
      (await request(server, 'GET', `/api/github/repos${query}`, { cookie: ownerCookie })).json<{ name: string }[]>().map((r) => r.name);
    expect(await names('')).toHaveLength(100);
    expect((await names('?page=2')).at(-1)).toBe('r150');
    expect(await names('?page=3')).toEqual([]);
    for (const bad of ['0', '-1', 'x', '']) expect((await names(`?page=${bad}`))[0]).toBe('r0');
  });

  it('says what to do about an ended sign-in and a used-up limit', async () => {
    const asked = async (path: string) => {
      const res = await request(server, 'GET', path, { cookie: ownerCookie });
      return [res.status, res.json<{ error: string }>().error];
    };
    try {
      for (const [status, message, shown] of [
        [401, 'Bad credentials', /^GitHub no longer accepts this connection\./],
        [403, 'API rate limit exceeded for user ID 9.', /^GitHub's limit on requests is used up for now\./],
      ] as const) {
        fake.failOn('GET', /./, status, message);
        for (const path of ['/api/github/repos', '/api/github/repos/octo/paper/check'])
          expect(await asked(path)).toEqual([502, expect.stringMatching(shown)]);
        fake.clearFailures();
      }
      // Where GitHub's answer is part of another.
      fake.addRepo('octo/ended');
      const P = createProject(server, db, owner, { 'main.typ': 'x' }, { githubRepoFullName: 'octo/ended', githubBranch: 'main', githubLastSyncSha: 'c' });
      fake.failOn('GET', /./, 401, 'Bad credentials');
      const ended = expect.stringContaining('Reconnect GitHub in your account settings.');
      const status = await request(server, 'GET', `/api/github/projects/${P}/github/status`, { cookie: ownerCookie });
      expect(status.json()).toMatchObject({ linked: true, error: ended });
      const push = await request(server, 'POST', `/api/github/projects/${P}/github/push`, { cookie: ownerCookie, json: { commitMessage: 'm' } });
      expect([push.status, push.json()]).toEqual([500, { error: ended }]);
      fake.clearFailures();
      fake.failOn('GET', /./, 403, 'Resource protected by organization SAML enforcement.');
      expect(await asked('/api/github/repos/octo/paper/check')).toEqual([403, 'Cannot access repository']);
    } finally {
      fake.clearFailures();
    }
  });

  it('needs a token and a session', async () => {
    const start = fake.log.length;
    const res = await request(server, 'GET', '/api/github/repos', { cookie: noTokenCookie });
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: 'GitHub not connected' });
    expect(fake.log.slice(start)).toEqual([]);
    const anon = await request(server, 'GET', '/api/github/repos');
    expect(anon.status).toBe(401);
    expect(anon.json()).toEqual({ error: 'Unauthorized' });
    expect(fake.log.slice(start)).toEqual([]);
  });
});

describe('GET /api/github/repos/:owner/:repo/check', () => {
  it('check reports the .typ files of the default branch', async () => {
    fake.addRepo('octo/check', { defaultBranch: 'trunk' });
    const c = fake.commit('octo/check', 'trunk', {
      'main.typ': 'm\n',
      'chapters/a.typ': 'a\n',
      'README.md': 'r\n',
      'img/x.png': PNG10,
      'UPPER.TYP': 'u\n',
    });
    const start = fake.log.length;
    const res = await request(server, 'GET', '/api/github/repos/octo/check/check', { cookie: ownerCookie });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({
      hasTypFiles: true,
      typFiles: ['chapters/a.typ', 'main.typ'],
      defaultBranch: 'trunk',
      totalFiles: 5,
    });
    const logged = fake.log.slice(start);
    checkAuth(logged, TOKEN);
    expect(logged.some((r) => r.method === 'GET' && /\/repos\/octo\/check$/.test(r.path))).toBe(true);
    expect(logged.some((r) => r.method === 'GET' && decodedRef(r.path) === 'heads/trunk')).toBe(true);
    expect(
      logged.some(
        (r) =>
          r.method === 'GET' &&
          new RegExp('/git/trees/' + c + '$').test(r.path) &&
          r.query.get('recursive') !== null,
      ),
    ).toBe(true);
  });

  it('lists the branches in pages, and checks the one asked for', async () => {
    fake.addRepo('octo/branches');
    for (let i = 0; i < 100; i++) fake.commit('octo/branches', `b${i}`, {});
    fake.commit('octo/branches', 'größe/v 2', { 'x.typ': 'x' });
    const ask = (path: string) => request(server, 'GET', `/api/github/repos/octo/${path}`, { cookie: ownerCookie });
    expect((await ask('branches/branches')).json()).toHaveLength(100);
    expect((await ask('branches/branches?page=2')).json()).toEqual(['größe/v 2']);
    const check = await ask(`branches/check?branch=${encodeURIComponent('größe/v 2')}`);
    expect(check.json()).toMatchObject({ typFiles: ['x.typ'], totalFiles: 1 });
    for (const path of ['branches/check?branch=gone', 'missing/branches']) expect((await ask(path)).status).toBe(403);
  });

  it('a repository without .typ files', async () => {
    fake.addRepo('octo/plain');
    fake.commit('octo/plain', 'main', { 'README.md': 'r\n' });
    const start = fake.log.length;
    const res = await request(server, 'GET', '/api/github/repos/octo/plain/check', { cookie: ownerCookie });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ hasTypFiles: false, typFiles: [], defaultBranch: 'main', totalFiles: 1 });
    checkAuth(fake.log.slice(start), TOKEN);
  });

  it('unreachable repositories are 403', async () => {
    const start = fake.log.length;
    const missing = await request(server, 'GET', '/api/github/repos/octo/missing/check', { cookie: ownerCookie });
    expect(missing.status).toBe(403);
    expect(missing.json()).toEqual({ error: 'Cannot access repository' });

    fake.addRepo('octo/empty');
    const empty = await request(server, 'GET', '/api/github/repos/octo/empty/check', { cookie: ownerCookie });
    expect(empty.status).toBe(403);
    expect(empty.json()).toEqual({ error: 'Cannot access repository' });

    const nt = await request(server, 'GET', '/api/github/repos/octo/check/check', { cookie: noTokenCookie });
    expect(nt.status).toBe(400);
    expect(nt.json()).toEqual({ error: 'GitHub not connected' });
    checkAuth(fake.log.slice(start), TOKEN);
  });
});
