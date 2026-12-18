import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authCookie } from '../../src/auth.js';
import { createUser, openDb, type Db } from '../../src/db.js';
import { startGithubMock, type GithubMock } from '../../src/github-mock.js';
import { request } from '../../src/http.js';
import { startServer, stopAll, type TestServer } from '../../src/server.js';
import { FakeGithub, decodedRef, type FakeRequest } from './fake-github.js';

const TOKEN = 'gho_owner';
const PNG10 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

let mock: GithubMock;
let fake: FakeGithub;
let server: TestServer;
let db: Db;
let ownerCookie: string;
let noTokenCookie: string;

beforeAll(async () => {
  mock = await startGithubMock();
  fake = new FakeGithub(mock);
  server = await startServer({ env: { GITHUB_API_URL: mock.apiUrl } });
  db = openDb(server);
  const o = createUser(db, 'Owner');
  const n = createUser(db, 'NoToken');
  db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run(TOKEN, o);
  ownerCookie = await authCookie(o);
  noTokenCookie = await authCookie(n);
});

afterAll(async () => {
  db.close();
  await stopAll();
  await mock.close();
});

function checkAuth(reqs: FakeRequest[]): void {
  for (const r of reqs) {
    expect(r.headers.authorization).toMatch(new RegExp('^(token|bearer) ' + TOKEN + '$', 'i'));
    expect(r.headers['user-agent']).toBeTruthy();
  }
}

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
    checkAuth(logged);
    expect(
      logged.some(
        (r) =>
          r.method === 'GET' &&
          /\/user\/repos$/.test(r.path) &&
          r.query.get('sort') === 'updated' &&
          r.query.get('per_page') === '50',
      ),
    ).toBe(true);
  });

  it('an empty list', async () => {
    fake.userRepos = [];
    const start = fake.log.length;
    const res = await request(server, 'GET', '/api/github/repos', { cookie: ownerCookie });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual([]);
    checkAuth(fake.log.slice(start));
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
    checkAuth(logged);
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

  it('a repository without .typ files', async () => {
    fake.addRepo('octo/plain');
    fake.commit('octo/plain', 'main', { 'README.md': 'r\n' });
    const start = fake.log.length;
    const res = await request(server, 'GET', '/api/github/repos/octo/plain/check', { cookie: ownerCookie });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ hasTypFiles: false, typFiles: [], defaultBranch: 'main', totalFiles: 1 });
    checkAuth(fake.log.slice(start));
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
    checkAuth(fake.log.slice(start));
  });
});
