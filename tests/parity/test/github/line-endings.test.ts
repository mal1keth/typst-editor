import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authCookie } from '../../src/auth.js';
import { createProject, createUser, openDb, projectDir, type Db } from '../../src/db.js';
import { startGithubMock, type GithubMock } from '../../src/github-mock.js';
import { request } from '../../src/http.js';
import { startServer, stopAll, type TestServer } from '../../src/server.js';
import { TARGET } from '../../src/target.js';
import { FakeGithub, gitBlobSha } from './fake-github.js';

// D-065: N9 (fix/n9-line-endings @ d9c8aed) is Rust-only; Node is frozen without it, so the
// rows that need the fix are skipped on Node (an intentional difference).
const N9_FIX_ONLY = TARGET === 'node';

const TOKEN = 'gho_owner';
const CRLF = '= T\r\n\r\nline two\r\nline three\r\n';
const LF_EDIT = '= T\n\nline 2\nline three\n';
const CRLF_EDIT = '= T\r\n\r\nline 2\r\nline three\r\n';

let mock: GithubMock;
let fake: FakeGithub;
let server: TestServer;
let db: Db;
let O: string;
let ownerCookie: string;

beforeAll(async () => {
  mock = await startGithubMock();
  fake = new FakeGithub(mock);
  server = await startServer({ env: { GITHUB_API_URL: mock.apiUrl } });
  db = openDb(server);
  O = createUser(db, 'Owner');
  db.prepare('UPDATE users SET github_access_token = ? WHERE id = ?').run(TOKEN, O);
  ownerCookie = await authCookie(O);
});

afterAll(async () => {
  db.close();
  await stopAll();
  await mock.close();
});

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

function historyCount(projectId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM edit_history WHERE project_id = ?')
    .get(projectId) as { n: number };
  return row.n;
}

function patch(p: string, hunks: string): string {
  return 'Index: ' + p + '\n' + '='.repeat(67) + '\n--- ' + p + '\t\n+++ ' + p + '\t\n' + hunks;
}

interface FileRow {
  file_path: string;
  diff_type: string;
  unified_diff: string | null;
  source: string;
}

function fileRows(projectId: string): FileRow[] {
  return db
    .prepare(
      'SELECT f.file_path, f.diff_type, f.unified_diff, h.source FROM edit_history_files f JOIN edit_history h ON f.history_id = h.id WHERE h.project_id = ? ORDER BY h.created_at, h.rowid',
    )
    .all(projectId) as FileRow[];
}

function put(p: string, path: string, body: unknown) {
  return request(server, 'PUT', `/api/projects/${p}/files/${path}`, {
    cookie: ownerCookie,
    json: body,
  });
}

function push(p: string) {
  return request(server, 'POST', `/api/github/projects/${p}/github/push`, {
    cookie: ownerCookie,
    json: { commitMessage: 'm' },
  });
}

function autoPull(p: string) {
  return request(server, 'POST', `/api/github/projects/${p}/github/auto-pull`, {
    cookie: ownerCookie,
  });
}

function disk(p: string, path: string): string {
  return readFileSync(join(projectDir(server, p), path), 'utf8');
}

function plain(name: string, files: Record<string, string>): string {
  return createProject(server, db, O, files, { name });
}

/** A project linked to `repo`, synced at `sync`, whose disk holds `files`. */
function linked(name: string, repo: string, files: Record<string, string>, sync: string): string {
  return createProject(server, db, O, files, {
    name,
    githubRepoFullName: repo,
    githubBranch: 'main',
    githubLastSyncSha: sync,
  });
}

function blobText(b: { content: string }): string {
  return Buffer.from(b.content, 'base64').toString('latin1');
}

describe('line endings outside the editor', () => {
  it.skipIf(N9_FIX_ONLY)('D-903(a): a save keeps the CRLF style of the file', async () => {
    const P = plain('crlf-put', { 'main.typ': CRLF });
    const res = await put(P, 'main.typ', { content: LF_EDIT });
    expect(res.status).toBe(200);
    expect(disk(P, 'main.typ')).toBe(CRLF_EDIT);
    const got = await request(server, 'GET', `/api/projects/${P}/files/main.typ`, {
      cookie: ownerCookie,
    });
    expect(got.status).toBe(200);
    expect(got.json<{ content: string }>().content).toBe(CRLF_EDIT);
  });

  it.skipIf(N9_FIX_ONLY)('D-904: the history of that save has no carriage returns', async () => {
    const P = plain('crlf-hist', { 'main.typ': CRLF });
    expect((await put(P, 'main.typ', { content: LF_EDIT })).status).toBe(200);
    await waitForHistory(P, 1);
    const rows = fileRows(P);
    expect(rows).toHaveLength(1);
    expect(rows[0].diff_type).toBe('modify');
    expect(rows[0].unified_diff).toBe(
      patch('main.typ', '@@ -1,4 +1,4 @@\n = T\n \n-line two\n+line 2\n line three\n'),
    );
    expect(rows[0].unified_diff).not.toContain('\r');
  });

  it.skipIf(N9_FIX_ONLY)('D-903(a) and D-904: an EOL-only save changes nothing and records nothing', async () => {
    const P = plain('crlf-eol-only', { 'main.typ': CRLF });
    const res = await put(P, 'main.typ', { content: '= T\n\nline two\nline three\n' });
    expect(res.status).toBe(200);
    expect(disk(P, 'main.typ')).toBe(CRLF);
    await sleep(300);
    expect(historyCount(P)).toBe(0);
  });

  it('LF files and new files are unchanged', async () => {
    const P = plain('lf-put', { 'a.typ': 'a\nb\n' });
    expect((await put(P, 'a.typ', { content: 'a\nB\n' })).status).toBe(200);
    expect(disk(P, 'a.typ')).toBe('a\nB\n');
    const created = await request(server, 'POST', `/api/projects/${P}/files`, {
      cookie: ownerCookie,
      json: { path: 'new.typ', content: 'x\r\ny\r\n' },
    });
    expect(created.status).toBeLessThan(300);
    expect(disk(P, 'new.typ')).toBe('x\r\ny\r\n');
  });

  it('D-909: a save without a string body behaves the same for CRLF and LF files', async () => {
    const P = plain('bad-body', { 'crlf.typ': CRLF, 'lf.typ': 'a\nb\n' });
    const r1 = await put(P, 'crlf.typ', {});
    const r2 = await put(P, 'lf.typ', {});
    expect(r1.status).toBeGreaterThanOrEqual(400);
    expect(r2.status).toBe(r1.status);
    expect(disk(P, 'crlf.typ')).toBe(CRLF);
    expect(disk(P, 'lf.typ')).toBe('a\nb\n');
  });

  it.skipIf(N9_FIX_ONLY)('D-905: a push restores the CRLF style of a legacy file', async () => {
    fake.addRepo('octo/legacy');
    const c = fake.commit('octo/legacy', 'main', { 'main.typ': 'l1\r\nl2\r\nl3\r\n' });
    const P = linked('Legacy', 'octo/legacy', { 'main.typ': 'l1\nL2\nl3\n' }, c);
    const blobs0 = fake.createdBlobs.length;
    const res = await push(P);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      commitSha: fake.createdCommits.at(-1)!.sha,
      changedFiles: 1,
      deletedFiles: 0,
    });
    const blobs = fake.createdBlobs.slice(blobs0);
    expect(blobs.map(blobText)).toEqual(['l1\r\nL2\r\nl3\r\n']);
    expect(fake.createdTrees.at(-1)!.tree).toEqual([
      { path: 'main.typ', mode: '100644', type: 'blob', sha: gitBlobSha('l1\r\nL2\r\nl3\r\n') },
    ]);
    expect(disk(P, 'main.typ')).toBe('l1\nL2\nl3\n');
  });

  it.skipIf(N9_FIX_ONLY)('D-905: a push of a line-ending-only difference has nothing to push', async () => {
    fake.addRepo('octo/eolonly');
    const c = fake.commit('octo/eolonly', 'main', { 'main.typ': 'a\r\nb\r\n' });
    const P = linked('EolOnly', 'octo/eolonly', { 'main.typ': 'a\nb\n' }, c);
    const blobs0 = fake.createdBlobs.length;
    const res = await push(P);
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: 'Nothing to push — all files match remote.' });
    expect(fake.createdBlobs.length).toBe(blobs0);
  });

  it('D-905: a push to an LF repo is unchanged', async () => {
    fake.addRepo('octo/lfrepo');
    const c = fake.commit('octo/lfrepo', 'main', { 'main.typ': 'a\nb\n' });
    const P = linked('LfRepo', 'octo/lfrepo', { 'main.typ': 'a\nB\n' }, c);
    const blobs0 = fake.createdBlobs.length;
    const res = await push(P);
    expect(res.status).toBe(200);
    expect(fake.createdBlobs.slice(blobs0).map(blobText)).toEqual(['a\nB\n']);
  });

  it.skipIf(N9_FIX_ONLY)('D-901: import, edit, push keeps CRLF all the way', async () => {
    fake.addRepo('octo/roundtrip');
    fake.commit('octo/roundtrip', 'main', { 'main.typ': CRLF });
    const imp = await request(server, 'POST', '/api/github/import', {
      cookie: ownerCookie,
      json: { repoFullName: 'octo/roundtrip' },
    });
    expect(imp.status).toBe(201);
    const P = imp.json<{ projectId: string }>().projectId;
    expect(disk(P, 'main.typ')).toBe(CRLF);
    expect((await put(P, 'main.typ', { content: LF_EDIT })).status).toBe(200);
    const blobs0 = fake.createdBlobs.length;
    const res = await push(P);
    expect(res.status).toBe(200);
    expect(fake.createdBlobs.slice(blobs0).map(blobText)).toEqual([CRLF_EDIT]);
  });

  it.skipIf(N9_FIX_ONLY)('D-904: an auto-pull writes the remote bytes and records a plain diff', async () => {
    fake.addRepo('octo/pull');
    const c1 = fake.commit('octo/pull', 'main', { 'a.typ': 'x\r\ny\r\n' });
    const c2 = fake.commit('octo/pull', 'main', { 'a.typ': 'x\r\nY\r\n' });
    const P = linked('Pull', 'octo/pull', { 'a.typ': 'x\r\ny\r\n' }, c1);
    const res = await autoPull(P);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ pulled: true, commitSha: c2, fileCount: 1 });
    expect(disk(P, 'a.typ')).toBe('x\r\nY\r\n');
    await waitForHistory(P, 1);
    expect(fileRows(P)).toEqual([
      {
        file_path: 'a.typ',
        diff_type: 'modify',
        source: 'github_pull',
        unified_diff: patch('a.typ', '@@ -1,2 +1,2 @@\n x\n-y\n+Y\n'),
      },
    ]);
  });
});
