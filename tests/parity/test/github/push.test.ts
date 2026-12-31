import { mkdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { authCookie } from '../../src/auth.js';
import { addCollaborator, createProject, createUser, openDb, projectDir, type Db } from '../../src/db.js';
import { startGithubMock, type GithubMock } from '../../src/github-mock.js';
import { request } from '../../src/http.js';
import { startServer, type TestServer } from '../../src/server.js';
import { checkAuth, decodedRef, FakeGithub, type FakeRequest, gitBlobSha } from "./fake-github.js";
import { sleep } from "../../src/util.js";

const TOKEN = 'gho_owner';
const PNG10 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const byPath = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

let mock: GithubMock;
let fake: FakeGithub;
let server: TestServer;
let db: Db;
let O: string;
let N: string;
let ownerCookie: string;
let noTokenCookie: string;
let freshProject = '';

beforeAll(async () => {
  mock = await startGithubMock();
  fake = new FakeGithub(mock);
  server = await startServer({ env: { GITHUB_API_URL: mock.apiUrl } });
  db = openDb(server);
  O = createUser(db, 'Owner');
  N = createUser(db, 'No token');
  db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run(TOKEN, O);
  ownerCookie = await authCookie(O);
  noTokenCookie = await authCookie(N);
});

function post(p: string, body: unknown, cookie = ownerCookie) {
  return request(server, 'POST', `/api/github/projects/${p}/github/push`, { cookie, json: body });
}

const writes = (reqs: FakeRequest[]) => reqs.filter((r) => r.method !== 'GET');

function lastSync(p: string) {
  return db
    .prepare('SELECT github_last_sync_sha AS s, updated_at FROM projects WHERE id = ?')
    .get(p) as { s: string | null; updated_at: string };
}

function linked(
  name: string,
  repo: string,
  files: Record<string, string | Buffer>,
  sync?: string,
): string {
  return createProject(server, db, O, files, {
    name,
    githubRepoFullName: repo,
    githubBranch: 'main',
    ...(sync === undefined ? {} : { githubLastSyncSha: sync }),
  });
}

describe('POST /api/github/projects/:id/github/push', () => {
  it('pushes new, changed and deleted files and skips unchanged ones', async () => {
    fake.addRepo('octo/push');
    const c1 = fake.commit('octo/push', 'main', {
      'main.typ': '= One\n',
      'same.typ': 'same\n',
      'gone.typ': 'bye\n',
    });
    const tree1 = fake.repos.get('octo/push')!.commitTrees.get(c1)!;
    const P = linked(
      'Push',
      'octo/push',
      { 'main.typ': '= Two\n', 'same.typ': 'same\n', 'new.typ': 'new\n', 'img/logo.png': PNG10 },
      c1,
    );
    mkdirSync(join(projectDir(server, P), 'emptydir'));
    const start = fake.log.length;
    const blobs0 = fake.createdBlobs.length;
    const res = await post(P, { commitMessage: '  Update paper  ' });
    expect(res.status).toBe(200);
    const body = res.json<{ commitSha: string }>();
    expect(body).toEqual({
      ok: true,
      commitSha: fake.createdCommits.at(-1)!.sha,
      changedFiles: 3,
      deletedFiles: 1,
    });
    expect('skippedFiles' in body).toBe(false);
    const logged = fake.log.slice(start);
    checkAuth(logged, TOKEN);
    expect(logged.some((r) => r.method === 'GET' && decodedRef(r.path) === 'heads/main')).toBe(true);
    expect(
      logged.some((r) => r.method === 'GET' && r.path.split('?')[0].endsWith('/git/commits/' + c1)),
    ).toBe(true);
    expect(
      logged.some(
        (r) =>
          r.method === 'GET' &&
          r.path.split('?')[0].endsWith('/git/trees/' + tree1) &&
          r.query.get('recursive') !== null,
      ),
    ).toBe(true);
    const blobs = fake.createdBlobs.slice(blobs0);
    expect(blobs).toHaveLength(3);
    expect(blobs.every((b) => b.encoding === 'base64')).toBe(true);
    expect(blobs.map((b) => Buffer.from(b.content, 'base64').toString('hex')).sort()).toEqual(
      [Buffer.from('= Two\n'), Buffer.from('new\n'), PNG10].map((b) => b.toString('hex')).sort(),
    );
    const tree = fake.createdTrees.at(-1)!;
    expect(tree.base_tree).toBe(tree1);
    expect([...tree.tree].sort(byPath)).toEqual([
      { path: 'gone.typ', mode: '100644', type: 'blob', sha: null },
      { path: 'img/logo.png', mode: '100644', type: 'blob', sha: gitBlobSha(PNG10) },
      { path: 'main.typ', mode: '100644', type: 'blob', sha: gitBlobSha('= Two\n') },
      { path: 'new.typ', mode: '100644', type: 'blob', sha: gitBlobSha('new\n') },
    ]);
    expect(fake.createdCommits.at(-1)).toMatchObject({
      message: 'Update paper',
      tree: tree.sha,
      parents: [c1],
    });
    expect(fake.refUpdates.at(-1)).toEqual({
      repo: 'octo/push',
      ref: 'heads/main',
      sha: body.commitSha,
    });
    const sync = lastSync(P);
    expect(sync.s).toBe(body.commitSha);
    expect(sync.updated_at).toMatch(ISO_TS);
    const dir = projectDir(server, P);
    expect(readFileSync(join(dir, 'main.typ'), 'utf8')).toBe('= Two\n');
    expect(readFileSync(join(dir, 'same.typ'), 'utf8')).toBe('same\n');
    expect(readFileSync(join(dir, 'new.typ'), 'utf8')).toBe('new\n');
    expect(readFileSync(join(dir, 'img/logo.png')).equals(PNG10)).toBe(true);
    await sleep(2500);
    const n = db.prepare('SELECT COUNT(*) AS n FROM edit_history WHERE project_id = ?').get(P) as {
      n: number;
    };
    expect(n.n).toBe(0);
  });

  it('a never-synced project cannot push while the branch exists (D-415.3)', async () => {
    fake.addRepo('octo/fresh');
    const c = fake.commit('octo/fresh', 'main', { 'main.typ': 'a\n' });
    const P = linked('Fresh', 'octo/fresh', { 'main.typ': 'b\n' });
    freshProject = P;
    const res = await post(P, { commitMessage: 'm' });
    expect(res.status).toBe(409);
    expect(res.json()).toEqual({
      error: 'This project has not been pulled from GitHub yet. Pull first, or push to a new branch.',
      localSha: null,
      remoteSha: c,
    });
  });

  it('refuses when the remote moved since the last sync', async () => {
    fake.addRepo('octo/conflict');
    const c1 = fake.commit('octo/conflict', 'main', { 'main.typ': 'a\n' });
    const c2 = fake.commit('octo/conflict', 'main', { 'main.typ': 'b\n' });
    const P = linked('Conflict', 'octo/conflict', { 'main.typ': 'c\n' }, c1);
    const start = fake.log.length;
    const res = await post(P, { commitMessage: 'm' });
    expect(res.status).toBe(409);
    expect(res.json()).toEqual({
      error: 'Remote has new commits. Pull first.',
      localSha: c1,
      remoteSha: c2,
    });
    const logged = fake.log.slice(start);
    checkAuth(logged, TOKEN);
    expect(writes(logged)).toEqual([]);
    expect(lastSync(P).s).toBe(c1);
  });

  it('refuses when nothing changed', async () => {
    fake.addRepo('octo/same');
    const c = fake.commit('octo/same', 'main', { 'main.typ': 'same\n', 'img/logo.png': PNG10 });
    const P = linked('Same', 'octo/same', { 'main.typ': 'same\n', 'img/logo.png': PNG10 }, c);
    const start = fake.log.length;
    const res = await post(P, { commitMessage: 'm' });
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: 'Nothing to push — all files match remote.' });
    const logged = fake.log.slice(start);
    checkAuth(logged, TOKEN);
    expect(writes(logged)).toEqual([]);
  });

  it('requires a commit message, a link and a token, in that order', async () => {
    const unlinked = createProject(server, db, O, { 'main.typ': 'a\n' }, { name: 'Unlinked' });
    const start = fake.log.length;
    for (const body of [{}, { commitMessage: '   ' }]) {
      const res = await post(unlinked, body);
      expect(res.status).toBe(400);
      expect(res.json()).toEqual({ error: 'Commit message required' });
    }
    const res = await post(unlinked, { commitMessage: 'm' });
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: 'Project not linked to GitHub' });

    // without a token: the message check, then the link check, both before the token check
    addCollaborator(db, unlinked, N, 'write');
    const resA = await post(unlinked, { commitMessage: 'm' }, noTokenCookie);
    expect(resA.status).toBe(400);
    expect(resA.json()).toEqual({ error: 'Project not linked to GitHub' });
    const resB = await post(unlinked, {}, noTokenCookie);
    expect(resB.status).toBe(400);
    expect(resB.json()).toEqual({ error: 'Commit message required' });

    expect(freshProject).not.toBe('');
    addCollaborator(db, freshProject, N, 'write');
    const res2 = await post(freshProject, { commitMessage: 'm' }, noTokenCookie);
    expect(res2.status).toBe(400);
    expect(res2.json()).toEqual({ error: 'GitHub not connected' });
    expect(fake.log.slice(start)).toEqual([]);
  });

  it('GitHub errors become a 500 with GitHub message', async () => {
    fake.addRepo('octo/err');
    const c = fake.commit('octo/err', 'main', { 'main.typ': 'a\n' });
    const P = linked('Err', 'octo/err', { 'main.typ': 'b\n' }, c);
    const start = fake.log.length;
    try {
      fake.failOn('GET', /\/git\/ref\//, 404, 'Branch not found');
      const res = await post(P, { commitMessage: 'm' });
      expect(res.status).toBe(500);
      expect(res.json()).toEqual({ error: 'Push failed: Branch not found' });
    } finally {
      fake.clearFailures();
    }
    try {
      fake.failOn('POST', /\/git\/trees$/, 422, 'Invalid tree');
      const res = await post(P, { commitMessage: 'm' });
      expect(res.status).toBe(500);
      expect(res.json()).toEqual({ error: 'Push failed: Invalid tree' });
    } finally {
      fake.clearFailures();
    }
    const logged = fake.log.slice(start);
    checkAuth(logged, TOKEN);
    expect(logged.some((r) => r.method === 'PATCH')).toBe(false);
    expect(lastSync(P).s).toBe(c);
  });

  it('files over 50 MiB are skipped and reported', async () => {
    fake.addRepo('octo/big');
    const c = fake.commit('octo/big', 'main', { 'main.typ': 'a\n' });
    const P = linked('Big', 'octo/big', { 'main.typ': 'b\n' }, c);
    const f = join(projectDir(server, P), 'huge.bin');
    writeFileSync(f, '');
    truncateSync(f, 50 * 1024 * 1024 + 1);
    const start = fake.log.length;
    const blobs0 = fake.createdBlobs.length;
    const res = await post(P, { commitMessage: 'm' });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      commitSha: expect.any(String),
      changedFiles: 1,
      deletedFiles: 0,
      skippedFiles: ['huge.bin'],
    });
    checkAuth(fake.log.slice(start), TOKEN);
    expect(fake.createdBlobs.length - blobs0).toBe(1);
    expect(fake.createdTrees.at(-1)!.tree).toEqual([
      { path: 'main.typ', mode: '100644', type: 'blob', sha: gitBlobSha('b\n') },
    ]);
  });
});

describe('GET /api/github/projects/:id/github/push/preview', () => {
  const ask = (p: string, cookie = ownerCookie) => request(server, 'GET', `/api/github/projects/${p}/github/push/preview`, { cookie });

  it('lists what a push would send and sends nothing', async () => {
    fake.addRepo('octo/look');
    const c = fake.commit('octo/look', 'main', { 'main.typ': '= One\n', 'gone.typ': 'bye\n' });
    const P = linked('Look', 'octo/look', { 'main.typ': '= Two\n', 'pic.png': PNG10 }, c);
    const start = fake.log.length;
    const res = await ask(P);
    expect(res.status).toBe(200);
    const { files, skipped } = res.json<{ files: Array<{ path: string; diffType: string; unifiedDiff: string | null; tooLarge: boolean }>; skipped: string[] }>();
    expect([...files].sort(byPath).map((f) => [f.path, f.diffType, f.unifiedDiff?.split('@@\n')[1] ?? null, f.tooLarge])).toEqual([
      ['gone.typ', 'delete', '-bye\n', false],
      ['main.typ', 'modify', '-= One\n+= Two\n', false],
      ['pic.png', 'create', null, false],
    ]);
    expect(skipped).toEqual([]);
    expect(writes(fake.log.slice(start))).toEqual([]);
    expect(lastSync(P).s).toBe(c);
  });

  it('needs write access and a linked project', async () => {
    const P = linked('Look 2', 'octo/look', {});
    expect((await ask(P, noTokenCookie)).status).toBe(403);
    addCollaborator(db, P, N, 'read');
    expect((await ask(P, noTokenCookie)).status).toBe(403);
    const unlinked = createProject(server, db, O, {}, { name: 'Unlinked' });
    expect((await ask(unlinked)).json()).toEqual({ error: 'Project not linked to GitHub' });
    const failed = linked('Look 3', 'octo/nowhere', {}, 'c');
    expect((await ask(failed)).json()).toEqual({ error: 'Could not list the changes: the last synced commit is gone from GitHub. Pull first.' });
  });
});
