import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { authCookie } from '../../src/auth.js';
import { addCollaborator, createGuest, createProject, createUser, openDb, projectDir, type Db } from '../../src/db.js';
import { startGithubMock, type GithubMock } from '../../src/github-mock.js';
import { request } from '../../src/http.js';
import { startServer, type TestServer } from '../../src/server.js';
import { checkAuth, decodedRef, FakeGithub, type FakeRequest, gitBlobSha } from "./fake-github.js";
import { filesUnder } from "../../src/util.js";

// Safe pulls and pushes: D-410, D-411, D-412, D-413.
const OWNER_TOKEN = 'gho_owner';
const READER_TOKEN = 'gho_reader';

let mock: GithubMock;
let fake: FakeGithub;
let server: TestServer;
let db: Db;
let O: string;
let N: string;
let Rd: string;
let oCookie: string;
let nCookie: string;
let rCookie: string;
let seq = 0;

beforeAll(async () => {
  mock = await startGithubMock();
  fake = new FakeGithub(mock);
  server = await startServer({ env: { GITHUB_API_URL: mock.apiUrl } });
  db = openDb(server);
  O = createUser(db, 'Owner');
  N = createUser(db, 'No token');
  Rd = createUser(db, 'Reader');
  db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run(OWNER_TOKEN, O);
  db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run(READER_TOKEN, Rd);
  oCookie = await authCookie(O);
  nCookie = await authCookie(N);
  rCookie = await authCookie(Rd);
});

// D-437: push, pull and the preview share a per-user limiter (20 a minute), so each block runs as its own owner.
async function freshOwner(): Promise<void> {
  O = createUser(db, 'Owner' + ++seq);
  db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run(OWNER_TOKEN, O);
  oCookie = await authCookie(O);
}

const diskFiles = (dir: string): Record<string, string> =>
  Object.fromEntries(filesUnder(dir).map((f) => [relative(dir, f), readFileSync(f, 'utf8')]));

const writes = (reqs: FakeRequest[]): FakeRequest[] => reqs.filter((r) => r.method !== 'GET');

function lastSync(p: string): string | null {
  const row = db
    .prepare('SELECT github_last_sync_sha AS s FROM projects WHERE id = ?')
    .get(p) as { s: string | null };
  return row.s;
}

function pull(p: string, json?: unknown, cookie = oCookie) {
  return request(server, 'POST', `/api/github/projects/${p}/github/pull`, { cookie, json });
}
function preview(p: string, cookie = oCookie) {
  return request(server, 'GET', `/api/github/projects/${p}/github/pull/preview`, { cookie });
}
function autoPull(p: string, cookie = oCookie) {
  return request(server, 'POST', `/api/github/projects/${p}/github/auto-pull`, { cookie });
}
function push(p: string, json: unknown, cookie = oCookie) {
  return request(server, 'POST', `/api/github/projects/${p}/github/push`, { cookie, json });
}

function linked(
  owner: string,
  repo: string,
  files: Record<string, string>,
  sync?: string,
): string {
  return createProject(server, db, owner, files, {
    name: 'P' + ++seq,
    githubRepoFullName: repo,
    githubBranch: 'main',
    ...(sync === undefined ? {} : { githubLastSyncSha: sync }),
  });
}

describe('manual pull stages its download (D-410)', () => {
  beforeAll(freshOwner);
  it('A1: a failed download leaves the project as it was', async () => {
    fake.addRepo('octo/a1');
    fake.commit('octo/a1', 'main', { 'main.typ': '= Remote\n', 'b.typ': 'b\n' });
    const P = linked(O, 'octo/a1', { 'main.typ': '= Local\n', 'mine.typ': 'm\n' });
    const before = diskFiles(projectDir(server, P));
    fake.failOn('GET', new RegExp('/git/blobs/' + gitBlobSha('b\n') + '$'), 404, 'Blob gone');
    try {
      const res = await pull(P);
      expect(res.status).toBe(500);
    } finally {
      fake.clearFailures();
    }
    expect(diskFiles(projectDir(server, P))).toEqual(before);
    expect(lastSync(P)).toBeNull();
    const tmp = join(server.dataDir, '.write-tmp');
    if (existsSync(tmp)) {
      expect(readdirSync(tmp).filter((n) => n.startsWith('gh-'))).toEqual([]);
    }
  });

  it('A2: expectRemoteSha refuses a moved head before reading anything', async () => {
    fake.addRepo('octo/a2');
    const c1 = fake.commit('octo/a2', 'main', { 'main.typ': 'one\n' });
    const c2 = fake.commit('octo/a2', 'main', { 'main.typ': 'two\n' });
    const P = linked(O, 'octo/a2', { 'main.typ': 'local\n' });
    const before = diskFiles(projectDir(server, P));
    const start = fake.log.length;
    const res = await pull(P, { expectRemoteSha: c1 });
    expect(res.status).toBe(409);
    expect(res.json()).toEqual({
      error: 'The repository changed since the preview',
      remoteSha: c2,
    });
    const logged = fake.log.slice(start);
    checkAuth(logged, OWNER_TOKEN);
    for (const r of logged) {
      expect(r.method).toBe('GET');
      expect(decodedRef(r.path)).not.toBeNull();
    }
    expect(diskFiles(projectDir(server, P))).toEqual(before);
  });

  it('A3: a matching expectRemoteSha pulls', async () => {
    fake.addRepo('octo/a3');
    const head = fake.commit('octo/a3', 'main', { 'main.typ': 'one\n', 'x/y.typ': 'y\n' });
    const blobs = fake.repos.get('octo/a3')!.blobs.size;
    const P = linked(O, 'octo/a3', { 'main.typ': 'local\n' });
    const res = await pull(P, { expectRemoteSha: head });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true, commitSha: head, fileCount: blobs });
    expect(lastSync(P)).toBe(head);
  });

  it('A4: a file equal to the remote keeps its inode', async () => {
    fake.addRepo('octo/a4');
    fake.commit('octo/a4', 'main', { 'main.typ': 'same\n', 'new.typ': 'n\n' });
    const P = linked(O, 'octo/a4', { 'main.typ': 'same\n' });
    const path = join(projectDir(server, P), 'main.typ');
    const ino = statSync(path).ino;
    const res = await pull(P);
    expect(res.status).toBe(200);
    expect(statSync(path).ino).toBe(ino);
    expect(diskFiles(projectDir(server, P))).toEqual({ 'main.typ': 'same\n', 'new.typ': 'n\n' });
  });

  async function putFile(P: string, path: string, content: string): Promise<void> {
    const res = await request(server, 'PUT', `/api/projects/${P}/files/${path}`, {
      cookie: oCookie,
      json: { content },
    });
    expect(res.status).toBe(200);
  }

  it('A5: a file edited after the preview makes the confirmation stale (D-415.1)', async () => {
    fake.addRepo('octo/a5');
    const c1 = fake.commit('octo/a5', 'main', { 'a.typ': 'a\n' });
    const P = linked(O, 'octo/a5', {});
    expect((await pull(P)).status).toBe(200);
    await putFile(P, 'a.typ', 'a local\n');
    const pv = await preview(P);
    expect(pv.status).toBe(200);
    const body = pv.json<{ localToken: string; unpushed: Array<{ path: string }> }>();
    expect(body.unpushed.map((u) => u.path)).toEqual(['a.typ']);
    await putFile(P, 'a.typ', 'a newer\n');
    const res = await pull(P, { expectRemoteSha: c1, expectLocal: body.localToken });
    expect(res.status).toBe(409);
    expect(res.json()).toEqual({ error: 'Your files changed since the preview', remoteSha: c1 });
    expect(diskFiles(projectDir(server, P))).toEqual({ 'a.typ': 'a newer\n' });
  });

  it('A6: the same with an empty preview list', async () => {
    fake.addRepo('octo/a6');
    const c1 = fake.commit('octo/a6', 'main', { 'a.typ': 'a\n' });
    const P = linked(O, 'octo/a6', {});
    expect((await pull(P)).status).toBe(200);
    const pv = await preview(P);
    expect(pv.status).toBe(200);
    const body = pv.json<{ localToken: string; unpushed: unknown[] }>();
    expect(body.unpushed).toEqual([]);
    await putFile(P, 'a.typ', 'edited\n');
    const res = await pull(P, { expectRemoteSha: c1, expectLocal: body.localToken });
    expect(res.status).toBe(409);
    expect(res.json()).toEqual({ error: 'Your files changed since the preview', remoteSha: c1 });
    expect(diskFiles(projectDir(server, P))).toEqual({ 'a.typ': 'edited\n' });
  });

  it('A7: the right token and remote sha pull', async () => {
    fake.addRepo('octo/a7');
    const c1 = fake.commit('octo/a7', 'main', { 'a.typ': 'a\n' });
    const P = linked(O, 'octo/a7', {});
    expect((await pull(P)).status).toBe(200);
    await putFile(P, 'a.typ', 'a local\n');
    const pv = await preview(P);
    const { localToken } = pv.json<{ localToken: string }>();
    const res = await pull(P, { expectRemoteSha: c1, expectLocal: localToken });
    expect(res.status).toBe(200);
    expect(diskFiles(projectDir(server, P))).toEqual({ 'a.typ': 'a\n' });
  });
});

describe('GET pull/preview (D-410)', () => {
  beforeAll(freshOwner);
  it('B1: lists the unpushed files a pull would replace or remove', async () => {
    fake.addRepo('octo/b1');
    const c1 = fake.commit('octo/b1', 'main', { 'a.typ': 'a\n', 'b.typ': 'b\n' });
    const P = linked(O, 'octo/b1', {});
    expect((await pull(P)).status).toBe(200);
    const put = await request(server, 'PUT', `/api/projects/${P}/files/a.typ`, {
      cookie: oCookie,
      json: { content: 'a local\n' },
    });
    expect(put.status).toBe(200);
    const add = await request(server, 'POST', `/api/projects/${P}/files`, {
      cookie: oCookie,
      json: { path: 'n.typ', content: 'n\n' },
    });
    expect(add.status).toBeLessThan(300);
    const c2 = fake.commit('octo/b1', 'main', {
      'a.typ': 'a\n',
      'b.typ': 'b2\n',
      'c.typ': 'c\n',
    });
    const before = diskFiles(projectDir(server, P));
    const start = fake.log.length;
    const res = await preview(P);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({
      remoteSha: c2,
      localSha: c1,
      unpushed: [
        { path: 'a.typ', action: 'update' },
        { path: 'n.typ', action: 'delete' },
      ],
      localToken: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const logged = fake.log.slice(start);
    checkAuth(logged, OWNER_TOKEN);
    expect(writes(logged)).toEqual([]);
    expect(diskFiles(projectDir(server, P))).toEqual(before);
  });

  it('B2: a never-synced project lists every file the pull would replace', async () => {
    fake.addRepo('octo/b2');
    const c = fake.commit('octo/b2', 'main', { 'a.typ': 'a\n', 'z.typ': 'z\n' });
    const P = linked(O, 'octo/b2', { 'a.typ': 'x\n' });
    const res = await preview(P);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({
      remoteSha: c,
      localSha: null,
      unpushed: [{ path: 'a.typ', action: 'update' }],
      localToken: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('B3: refusals reach GitHub never', async () => {
    fake.addRepo('octo/b3');
    fake.commit('octo/b3', 'main', { 'a.typ': 'a\n' });
    const start = fake.log.length;

    const unlinked = createProject(server, db, O, { 'a.typ': 'a\n' }, { name: 'Unlinked' });
    let res = await preview(unlinked);
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: 'Project not linked to GitHub' });

    const shared = linked(O, 'octo/b3', { 'a.typ': 'a\n' });
    addCollaborator(db, shared, Rd, 'read');
    res = await preview(shared, rCookie);
    expect(res.status).toBe(403);
    expect(res.json()).toEqual({ error: 'Insufficient permissions' });

    addCollaborator(db, shared, N, 'write');
    res = await preview(shared, nCookie);
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: 'GitHub not connected' });

    const guest = createGuest(db);
    const gProject = linked(guest, 'octo/b3', { 'a.typ': 'a\n' });
    res = await preview(gProject, await authCookie(guest));
    expect(res.status).toBe(403);
    expect(res.json()).toEqual({ error: 'Sign in to use this feature', code: 'guest_forbidden' });

    expect(fake.log.slice(start)).toEqual([]);
  });
});

describe('auto-pull keeps local work (D-411)', () => {
  beforeAll(freshOwner);
  it('C1, C2: a diverged auto-pull applies nothing (D-415.2)', async () => {
    fake.addRepo('octo/c');
    const c1 = fake.commit('octo/c', 'main', { 'a.typ': 'a\n', 'b.typ': 'b\n', 'd.typ': 'd\n' });
    fake.commit('octo/c', 'main', {
      'a.typ': 'A remote\n',
      'b.typ': 'B remote\n',
    });
    const P = linked(
      O,
      'octo/c',
      { 'a.typ': 'a local\n', 'b.typ': 'b\n', 'd.typ': 'd local\n', 'scratch.typ': 's\n' },
      c1,
    );
    const before = diskFiles(projectDir(server, P));
    expect(before['b.typ']).toBe('b\n');
    const start = fake.log.length;
    for (let i = 0; i < 2; i++) {
      const res = await autoPull(P);
      expect(res.status).toBe(200);
      expect(res.json()).toEqual({
        pulled: false,
        reason: 'diverged',
        conflicts: ['a.typ', 'd.typ'],
      });
      expect(diskFiles(projectDir(server, P))).toEqual(before);
      expect(lastSync(P)).toBe(c1);
    }
    expect(fake.log.slice(start).filter((r) => /\/git\/blobs\//.test(r.path))).toEqual([]);
  });

  it('C3: a folder that becomes a file is pulled (D-415.5)', async () => {
    fake.addRepo('octo/c3');
    const s1 = fake.commit('octo/c3', 'main', { 'x/1.typ': 'one\n' });
    const s2 = fake.commit('octo/c3', 'main', { x: 'file\n' });
    const P = linked(O, 'octo/c3', { 'x/1.typ': 'one\n' }, s1);
    const res = await autoPull(P);
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ pulled: true, commitSha: s2 });
    expect(res.json<{ fileCount: number }>().fileCount).toBeGreaterThanOrEqual(1);
    expect(diskFiles(projectDir(server, P))).toEqual({ x: 'file\n' });
    expect(statSync(join(projectDir(server, P), 'x')).isFile()).toBe(true);
    expect(lastSync(P)).toBe(s2);
  });
});

describe('switching the branch (D-521)', () => {
  beforeAll(freshOwner);
  it('S1: previews and pulls the other branch, for the owner only', async () => {
    fake.addRepo('octo/s1');
    const c1 = fake.commit('octo/s1', 'main', { 'a.typ': 'a\n', 'only-main.typ': 'm\n' });
    const other = fake.commit('octo/s1', 'größe/v2', { 'a.typ': 'other\n' });
    const P = linked(O, 'octo/s1', { 'a.typ': 'mine\n', 'only-main.typ': 'm\n' }, c1);
    const url = `/api/github/projects/${P}/github`;
    const seen = await request(server, 'GET', `${url}/pull/preview?branch=${encodeURIComponent('größe/v2')}`, { cookie: oCookie });
    const { remoteSha, localToken, unpushed } = seen.json<{ remoteSha: string; localToken: string; unpushed: unknown }>();
    expect(remoteSha).toBe(other);
    expect(unpushed).toEqual([{ path: 'a.typ', action: 'update' }]);

    const W = createUser(db, 'Writer' + ++seq);
    db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run(OWNER_TOKEN, W);
    addCollaborator(db, P, W, 'write');
    const body = { branch: 'größe/v2', expectRemoteSha: remoteSha, expectLocal: localToken };
    expect((await pull(P, body, await authCookie(W))).status).toBe(403);
    expect(diskFiles(projectDir(server, P))).toEqual({ 'a.typ': 'mine\n', 'only-main.typ': 'm\n' });

    expect((await pull(P, body)).status).toBe(200);
    expect(diskFiles(projectDir(server, P))).toEqual({ 'a.typ': 'other\n' });
    const status = await request(server, 'GET', `${url}/status`, { cookie: oCookie });
    expect(status.json()).toMatchObject({ branch: 'größe/v2', localSha: other, inSync: true });

    // A panel that still shows main must not push to the other branch.
    writeFileSync(join(projectDir(server, P), 'a.typ'), 'edited\n');
    const refs = fake.refUpdates.length;
    expect((await push(P, { commitMessage: 'm', branch: 'main' })).status).toBe(412);
    expect(fake.refUpdates.length).toBe(refs);
    expect((await push(P, { commitMessage: 'm', branch: 'größe/v2' })).status).toBe(200);
  });
});

describe('cut file lists are refused (D-415.4, D-524)', () => {
  beforeAll(freshOwner);
  it('E1: manual pull and auto-pull write nothing', async () => {
    const repo = fake.addRepo('octo/e1');
    const c1 = fake.commit('octo/e1', 'main', { 'a.typ': 'a\n' });
    fake.commit('octo/e1', 'main', { 'a.typ': 'a2\n', 'n.typ': 'n\n' });
    repo.truncatedTrees = true;
    const P1 = linked(O, 'octo/e1', { 'keep.typ': 'k\n' });
    const before1 = diskFiles(projectDir(server, P1));
    const res = await pull(P1);
    expect(res.status).not.toBe(200);
    expect(JSON.stringify(res.json())).toContain('GitHub lists only part of this repository');
    expect(diskFiles(projectDir(server, P1))).toEqual(before1);
    expect(lastSync(P1)).toBeNull();

    const P2 = linked(O, 'octo/e1', { 'a.typ': 'a\n' }, c1);
    const before2 = diskFiles(projectDir(server, P2));
    const auto = (await autoPull(P2)).json<{ reason: string; error: string }>();
    expect(auto.reason).toBe('error');
    expect(auto.error).toContain('GitHub lists only part of this repository');
    expect(diskFiles(projectDir(server, P2))).toEqual(before2);
    expect(lastSync(P2)).toBe(c1);

    const check = await request(server, 'GET', '/api/github/repos/octo/e1/check', { cookie: oCookie });
    const imported = await request(server, 'POST', '/api/github/import', { cookie: oCookie, json: { repoFullName: 'octo/e1' } });
    for (const refused of [check, imported]) {
      expect(refused.status).toBe(502);
      expect(refused.json<{ error: string }>().error).toContain('GitHub lists only part of this repository');
    }
    expect((await request(server, 'GET', '/api/github/imports', { cookie: oCookie })).json()).toEqual([]);
  });
});

describe('push to a new branch (D-412)', () => {
  beforeAll(freshOwner);
  function diverged(repo: string): { c1: string; c2: string; P: string } {
    fake.addRepo(repo);
    const c1 = fake.commit(repo, 'main', { 'main.typ': 'a\n' });
    const c2 = fake.commit(repo, 'main', { 'main.typ': 'remote\n' });
    const P = linked(O, repo, { 'main.typ': 'local\n' }, c1);
    return { c1, c2, P };
  }

  it('D1: pushes onto a new branch from the last sync commit', async () => {
    const { c1, c2, P } = diverged('octo/d1');
    const repo = fake.repos.get('octo/d1')!;
    let res = await push(P, { commitMessage: 'm' });
    expect(res.status).toBe(409);
    expect(res.json()).toEqual({
      error: 'Remote has new commits. Pull first.',
      localSha: c1,
      remoteSha: c2,
    });

    const start = fake.log.length;
    res = await push(P, { commitMessage: 'm', newBranch: 'typst-editor/x' });
    expect(res.status).toBe(200);
    const commit = fake.createdCommits.at(-1)!;
    expect(res.json()).toEqual({
      ok: true,
      commitSha: commit.sha,
      changedFiles: 1,
      deletedFiles: 0,
      branch: 'typst-editor/x',
    });
    expect(commit.parents).toEqual([c1]);
    expect(fake.createdTrees.at(-1)!.base_tree).toBe(repo.commitTrees.get(c1));
    expect(fake.createdRefs.at(-1)).toEqual({
      repo: 'octo/d1',
      ref: 'refs/heads/typst-editor/x',
      sha: commit.sha,
    });
    const logged = fake.log.slice(start);
    checkAuth(logged, OWNER_TOKEN);
    expect(logged.filter((r) => r.method === 'PATCH')).toEqual([]);
    expect(lastSync(P)).toBe(c1);
    expect(repo.refs.get('main')).toBe(c2);
  });

  it('D2: opens a pull request', async () => {
    const { P } = diverged('octo/d2');
    const res = await push(P, {
      commitMessage: 'm',
      newBranch: 'typst-editor/y',
      openPullRequest: true,
    });
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({
      ok: true,
      branch: 'typst-editor/y',
      pullRequestNumber: 1,
      pullRequestUrl: 'https://github.com/octo/d2/pull/1',
    });
    expect(fake.createdPulls.at(-1)).toMatchObject({
      repo: 'octo/d2',
      title: 'm',
      head: 'typst-editor/y',
      base: 'main',
    });
  });

  it('D3: a failed pull request does not fail the push', async () => {
    const { P } = diverged('octo/d3');
    fake.failOn('POST', /\/pulls$/, 422, 'Validation Failed');
    try {
      const res = await push(P, {
        commitMessage: 'm',
        newBranch: 'typst-editor/z',
        openPullRequest: true,
      });
      expect(res.status).toBe(200);
      const body = res.json<Record<string, unknown>>();
      expect(body.pullRequestError).toBe('Validation Failed');
      expect(body).not.toHaveProperty('pullRequestUrl');
    } finally {
      fake.clearFailures();
    }
    expect(fake.createdRefs.at(-1)).toMatchObject({
      repo: 'octo/d3',
      ref: 'refs/heads/typst-editor/z',
    });
  });

  it('D4: bad and existing branch names are refused before any write', async () => {
    const { P } = diverged('octo/d4');
    const start = fake.log.length;
    let res = await push(P, { commitMessage: 'm', newBranch: 'bad..name' });
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: 'Invalid branch name' });
    res = await push(P, { commitMessage: 'm', newBranch: 'main' });
    expect(res.status).toBe(409);
    expect(res.json()).toEqual({ error: 'Branch already exists', branch: 'main' });
    expect(writes(fake.log.slice(start))).toEqual([]);
  });

  it('D5: a never-synced plain push is refused, a new branch works (D-415.3)', async () => {
    fake.addRepo('octo/d5');
    const head = fake.commit('octo/d5', 'main', { 'main.typ': 'remote\n' });
    const P = linked(O, 'octo/d5', { 'main.typ': 'local\n' });
    const start = fake.log.length;
    let res = await push(P, { commitMessage: 'm' });
    expect(res.status).toBe(409);
    expect(res.json()).toEqual({
      error: 'This project has not been pulled from GitHub yet. Pull first, or push to a new branch.',
      localSha: null,
      remoteSha: head,
    });
    expect(writes(fake.log.slice(start))).toEqual([]);

    res = await push(P, { commitMessage: 'm', newBranch: 'typst-editor/z' });
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, branch: 'typst-editor/z' });
    expect(fake.createdCommits.at(-1)!.parents).toEqual([head]);
  });
});

describe('re-linking resets the sync point; the sync limiter (D-437)', () => {
  beforeAll(freshOwner);
  const link = (p: string, json: unknown) =>
    request(server, 'POST', `/api/github/projects/${p}/github/link`, { cookie: oCookie, json });

  it('H1: re-linking to another branch nulls the sync sha, so auto-pull answers never-synced', async () => {
    fake.addRepo('octo/h1');
    const head = fake.commit('octo/h1', 'main', { 'main.typ': 'one\n' });
    const P = linked(O, 'octo/h1', { 'main.typ': 'one\n' }, head);
    const res = await link(P, { repoFullName: 'octo/h1', branch: 'other' });
    expect(res.status).toBe(200);
    expect(lastSync(P)).toBeNull();
    const start = fake.log.length;
    const auto = await autoPull(P);
    expect(auto.json()).toEqual({ pulled: false, reason: 'never-synced' });
    expect(fake.log.slice(start)).toEqual([]);
  });

  it('H2: re-linking to another repository nulls the sync sha too', async () => {
    fake.addRepo('octo/h2');
    fake.addRepo('octo/h2b');
    const head = fake.commit('octo/h2', 'main', { 'main.typ': 'one\n' });
    const P = linked(O, 'octo/h2', { 'main.typ': 'one\n' }, head);
    expect((await link(P, { repoFullName: 'octo/h2b' })).status).toBe(200);
    expect(lastSync(P)).toBeNull();
  });

  it('H3: re-linking to the same repository and branch keeps the sync sha', async () => {
    fake.addRepo('octo/h3');
    const head = fake.commit('octo/h3', 'main', { 'main.typ': 'one\n' });
    const P = linked(O, 'octo/h3', { 'main.typ': 'one\n' }, head);
    expect((await link(P, { repoFullName: 'octo/h3', branch: 'main' })).status).toBe(200);
    expect(lastSync(P)).toBe(head);
  });

  it('H4: the preview answers 429 on the 21st call in a minute; push and pull share the limiter', async () => {
    // GITHUB_SYNC_PER_MINUTE is 20 per user, shared by push, pull and the preview.
    const F = createUser(db, 'Fresh');
    db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run(OWNER_TOKEN, F);
    const fCookie = await authCookie(F);
    fake.addRepo('octo/h4');
    fake.commit('octo/h4', 'main', { 'main.typ': 'remote\n' });
    const P = linked(F, 'octo/h4', { 'main.typ': 'local\n' });
    for (let i = 0; i < 20; i++) {
      expect((await preview(P, fCookie)).status).toBe(200);
    }
    const over = await preview(P, fCookie);
    expect(over.status).toBe(429);
    expect(over.json()).toEqual({ error: 'Too many GitHub requests. Try again shortly.' });
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    const start = fake.log.length;
    expect((await push(P, { commitMessage: 'm' }, fCookie)).status).toBe(429);
    expect((await pull(P, undefined, fCookie)).status).toBe(429);
    expect(fake.log.slice(start)).toEqual([]);
  });

  it('H5: requests the caller may not sync answer as before and spend nothing (D-437.3)', async () => {
    const G = createUser(db, 'FreshG');
    db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run(OWNER_TOKEN, G);
    const gCookie = await authCookie(G);
    const X = createUser(db, 'OtherX');
    fake.addRepo('octo/h5');
    fake.commit('octo/h5', 'main', { 'main.typ': 'remote\n' });
    const Q = linked(X, 'octo/h5', { 'main.typ': 'x\n' });
    const R = linked(X, 'octo/h5', { 'main.typ': 'x\n' });
    addCollaborator(db, R, G, 'read');
    const U = createProject(server, db, G, { 'main.typ': 'u\n' }, { name: 'U' + ++seq });
    const Mine = linked(G, 'octo/h5', { 'main.typ': 'local\n' });
    const start = fake.log.length;
    for (let i = 0; i < 25; i++) {
      expect((await preview('no-such-project', gCookie)).status).toBe(404);
      expect((await preview(Q, gCookie)).status).toBe(403);
      expect((await preview(R, gCookie)).status).toBe(403);
      expect((await preview(U, gCookie)).status).toBe(400);
    }
    expect((await pull(Q, undefined, gCookie)).status).toBe(403);
    expect((await push(Q, { commitMessage: 'm' }, gCookie)).status).toBe(403);
    expect((await pull(U, undefined, gCookie)).status).toBe(400);
    expect((await push(U, { commitMessage: 'm' }, gCookie)).status).toBe(400);
    expect(fake.log.slice(start)).toEqual([]);
    for (let i = 0; i < 20; i++) {
      expect((await preview(Mine, gCookie)).status).toBe(200);
    }
    expect((await preview(Mine, gCookie)).status).toBe(429);
  });
});
