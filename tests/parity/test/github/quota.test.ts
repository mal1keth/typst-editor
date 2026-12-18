import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authCookie } from '../../src/auth.js';
import { createProject, createUser, openDb, projectDir, type Db } from '../../src/db.js';
import { startGithubMock, type GithubMock } from '../../src/github-mock.js';
import { request } from '../../src/http.js';
import { startServer, stopAll, type TestServer } from '../../src/server.js';
import { TARGET } from '../../src/target.js';
import { FakeGithub } from './fake-github.js';

// D-442 / D-443.5: GitHub import and pull check the account quota and the project count before writing.
describe.skipIf(TARGET !== 'rust')('GitHub import and pull quota (D-442)', () => {
  let mock: GithubMock;
  let fake: FakeGithub;
  let server: TestServer;
  let db: Db;
  let cookie: string;
  let userId: string;
  let fullCookie: string;
  let fullUserId: string;

  beforeAll(async () => {
    mock = await startGithubMock();
    fake = new FakeGithub(mock);
    server = await startServer({
      env: { GITHUB_API_URL: mock.apiUrl, ACCOUNT_QUOTA_MB: '1', ACCOUNT_MAX_PROJECTS: '3', QUOTA_LAND_WITHIN_MS: '1500' },
    });
    db = openDb(server);
    userId = createUser(db, 'Quota user');
    fullUserId = createUser(db, 'Full user');
    db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run('gho_q', userId);
    db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run('gho_f', fullUserId);
    cookie = await authCookie(userId);
    fullCookie = await authCookie(fullUserId);
    fake.addRepo('octo/big');
    fake.commit('octo/big', 'main', { 'main.typ': '= Big\n', 'big.bin': Buffer.alloc(2 * 1024 * 1024, 1) });
    fake.addRepo('octo/small');
    fake.commit('octo/small', 'main', { 'main.typ': '= Small\n' });
  });

  afterAll(async () => {
    db.close();
    await stopAll();
    await mock.close();
  });

  function diskBytes(dir: string): number {
    let total = 0;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      total += e.isDirectory() ? diskBytes(p) : statSync(p).size;
    }
    return total;
  }

  const count = (owner: string): number =>
    (db.prepare('SELECT COUNT(*) AS n FROM projects WHERE owner_id = ?').get(owner) as { n: number }).n;

  it('refuses an import over the quota and creates no project', async () => {
    const res = await request(server, 'POST', '/api/github/import', {
      cookie,
      json: { repoFullName: 'octo/big' },
    });
    expect(res.status).toBe(413);
    expect((res.json() as { code: string }).code).toBe('quota_exceeded');
    expect(count(userId)).toBe(0);
  });

  it('refuses a pull over the quota and leaves the disk unchanged', async () => {
    const P = createProject(server, db, userId, { 'main.typ': '= Local\n' }, {
      name: 'Pull',
      githubRepoFullName: 'octo/big',
      githubBranch: 'main',
    });
    const before = diskBytes(projectDir(server, P));
    const res = await request(server, 'POST', `/api/github/projects/${P}/github/pull`, { cookie });
    expect(res.status).toBe(413);
    expect((res.json() as { code: string }).code).toBe('quota_exceeded');
    expect(diskBytes(projectDir(server, P))).toBe(before);
  });

  it('refuses an auto-pull over the quota and leaves the disk unchanged', async () => {
    // D-415: a never-synced project answers before any import, and an unreadable tree also answers
    // reason "error". So the last sync is a real small commit and the head a later commit with a 2 MB blob.
    fake.addRepo('octo/grow');
    const synced = fake.commit('octo/grow', 'main', { 'main.typ': '= Local\n' });
    const P = createProject(server, db, userId, { 'main.typ': '= Local\n' }, {
      name: 'Auto',
      githubRepoFullName: 'octo/grow',
      githubBranch: 'main',
      githubLastSyncSha: synced,
    });
    fake.commit('octo/grow', 'main', { 'main.typ': '= Local\n', 'big.bin': Buffer.alloc(2 * 1024 * 1024, 1) });
    const before = diskBytes(projectDir(server, P));
    const res = await request(server, 'POST', `/api/github/projects/${P}/github/auto-pull`, { cookie });
    expect(res.status).toBe(200);
    const body = res.json() as { pulled: boolean; reason: string; error?: string };
    expect(body.pulled).toBe(false);
    expect(body.reason).toBe('error');
    expect(body.error).toContain('Storage limit reached');
    expect(diskBytes(projectDir(server, P))).toBe(before);
  });

  it('refuses an auto-pull whose merge plan does not fit beside local-only files (D-446.3)', async () => {
    fake.addRepo('octo/plan');
    const synced = fake.commit('octo/plan', 'main', { 'main.typ': '= Local\n' });
    // A fresh account: its usage is measured when the auto-pull first asks (D-446.1), after the files exist.
    const planUser = createUser(db, 'Plan user');
    db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run('gho_p', planUser);
    const planCookie = await authCookie(planUser);
    const P = createProject(
      server,
      db,
      planUser,
      { 'main.typ': '= Local\n', 'local-only.bin': Buffer.alloc(600 * 1024, 2) },
      { name: 'Plan', githubRepoFullName: 'octo/plan', githubBranch: 'main', githubLastSyncSha: synced },
    );
    fake.commit('octo/plan', 'main', { 'main.typ': '= Local\n', 'added.bin': Buffer.alloc(600 * 1024, 3) });
    const before = diskBytes(projectDir(server, P));
    const res = await request(server, 'POST', `/api/github/projects/${P}/github/auto-pull`, { cookie: planCookie });
    expect(res.status).toBe(200);
    const body = res.json() as { pulled: boolean; reason: string; error?: string };
    expect(body.pulled).toBe(false);
    expect(body.reason).toBe('error');
    expect(body.error).toContain('Storage limit reached');
    expect(diskBytes(projectDir(server, P))).toBe(before);
  });

  it('refuses an import past the project count with 403 project_limit', async () => {
    for (let i = 0; i < 3; i++) createProject(server, db, fullUserId, { 'main.typ': 'x\n' }, { name: `F${i}` });
    const res = await request(server, 'POST', '/api/github/import', {
      cookie: fullCookie,
      json: { repoFullName: 'octo/small' },
    });
    expect(res.status).toBe(403);
    expect((res.json() as { code: string }).code).toBe('project_limit');
    expect(count(fullUserId)).toBe(3);
  });
});
