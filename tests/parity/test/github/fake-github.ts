import { createHash } from 'node:crypto';
import { expect } from 'vitest';
import type { GithubMock } from '../../src/github-mock.js';
import { request } from '../../src/http.js';
import type { TestServer } from '../../src/server.js';
import { sleep } from '../../src/util.js';

export interface TreeEntry {
  path: string;
  mode: string;
  type: 'blob' | 'tree';
  sha: string;
  size?: number;
}
export interface FakeRepo {
  fullName: string;
  name: string;
  owner: string;
  private: boolean;
  defaultBranch: string;
  refs: Map<string, string>;
  commitTrees: Map<string, string>;
  trees: Map<string, TreeEntry[]>;
  blobs: Map<string, Buffer>;
  /** When true, recursive tree answers carry `truncated: true` (entries unchanged). */
  truncatedTrees?: boolean;
}
export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: string;
}
export interface CreatedTree {
  repo: string;
  sha: string;
  base_tree: string | undefined;
  tree: Array<{ path: string; mode: string; type: string; sha: string | null }>;
}
export interface CreatedCommit {
  repo: string;
  sha: string;
  message: string;
  tree: string;
  parents: string[];
}

interface Reply {
  status?: number;
  json?: unknown;
}
interface FailRule {
  method: string;
  pathPattern: RegExp;
  status: number;
  message: string;
}

/** Every request carries the user's token and a user agent. */
export function checkAuth(reqs: FakeRequest[], token: string): void {
  for (const r of reqs) {
    expect(r.headers.authorization).toMatch(new RegExp('^(token|bearer) ' + token + '$', 'i'));
    expect(r.headers['user-agent']).toBeTruthy();
  }
}

/** Waits until none of the account's imports runs; the errors of those that failed. */
export async function importsDone(server: TestServer, cookie: string): Promise<string[]> {
  for (;;) {
    const res = await request(server, 'GET', '/api/github/imports', { cookie });
    const imports = res.json<Array<{ error: string | null }>>();
    if (imports.every((i) => i.error !== null)) return imports.map((i) => i.error!);
    await sleep(50);
  }
}

export function sha1Hex(data: string | Buffer): string {
  return createHash('sha1').update(data).digest('hex');
}

export function gitBlobSha(content: string | Buffer): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  return sha1Hex(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]));
}

export function decodedRef(path: string): string | null {
  const m = /\/git\/refs?\/(.+)$/.exec(path.split('?')[0]);
  return m ? decodeURIComponent(m[1]) : null;
}

const DOC_URL = 'https://docs.github.com/rest';
const NOT_FOUND: Reply = {
  status: 404,
  json: { message: 'Not Found', documentation_url: DOC_URL },
};

export class FakeGithub {
  readonly repos = new Map<string, FakeRepo>();
  userRepos: unknown[] = [];
  readonly log: FakeRequest[] = [];
  readonly createdBlobs: Array<{ repo: string; content: string; encoding: string }> = [];
  readonly createdTrees: CreatedTree[] = [];
  readonly createdCommits: CreatedCommit[] = [];
  readonly refUpdates: Array<{ repo: string; ref: string; sha: string }> = [];
  readonly createdRefs: Array<{ repo: string; ref: string; sha: string }> = [];
  readonly createdPulls: Array<{
    repo: string;
    title: string;
    head: string;
    base: string;
    body: string;
  }> = [];
  private failures: FailRule[] = [];
  private counter = 0;

  constructor(mock: GithubMock) {
    for (const m of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE']) {
      mock.on(m, /.*/, (req) => this.handle(req));
    }
  }

  addRepo(fullName: string, opts?: { private?: boolean; defaultBranch?: string }): FakeRepo {
    const [owner, name] = fullName.split('/');
    const repo: FakeRepo = {
      fullName,
      name,
      owner,
      private: opts?.private ?? false,
      defaultBranch: opts?.defaultBranch ?? 'main',
      refs: new Map(),
      commitTrees: new Map(),
      trees: new Map(),
      blobs: new Map(),
    };
    this.repos.set(fullName, repo);
    return repo;
  }

  commit(fullName: string, branch: string, files: Record<string, string | Buffer>): string {
    const repo = this.repos.get(fullName);
    if (!repo) throw new Error('unknown repo ' + fullName);
    const n = ++this.counter;
    const commitSha = sha1Hex(`commit:${fullName}:${branch}:${n}`);
    const treeSha = sha1Hex(`tree:${commitSha}`);
    const entries: TreeEntry[] = [];
    const dirs = new Set<string>();
    for (const [path, content] of Object.entries(files)) {
      const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
      const sha = gitBlobSha(bytes);
      repo.blobs.set(sha, bytes);
      entries.push({ path, mode: '100644', type: 'blob', sha, size: bytes.length });
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
    }
    for (const dir of dirs) {
      entries.push({
        path: dir,
        mode: '040000',
        type: 'tree',
        sha: sha1Hex(`dir:${fullName}:${dir}:${n}`),
      });
    }
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    repo.trees.set(commitSha, entries);
    repo.trees.set(treeSha, entries);
    repo.commitTrees.set(commitSha, treeSha);
    repo.refs.set(branch, commitSha);
    return commitSha;
  }

  failOn(method: string, pathPattern: RegExp, status: number, message: string): void {
    this.failures.push({ method, pathPattern, status, message });
  }

  clearFailures(): void {
    this.failures = [];
  }

  private handle(req: FakeRequest): Reply {
    this.log.push({
      method: req.method,
      path: req.path,
      query: req.query,
      headers: req.headers,
      body: req.body,
    });
    const p = req.path.split('?')[0];
    const rule = this.failures.find((r) => r.method === req.method && r.pathPattern.test(p));
    if (rule) return { status: rule.status, json: { message: rule.message, documentation_url: DOC_URL } };

    let m: RegExpExecArray | null;
    const repoOf = (mm: RegExpExecArray): FakeRepo | undefined =>
      this.repos.get(mm[1] + '/' + mm[2]);

    if (req.method === 'GET') {
      if (/\/user\/repos$/.test(p)) {
        const size = Number(req.query.get('per_page') ?? 30);
        const start = (Number(req.query.get('page') ?? 1) - 1) * size;
        return { json: this.userRepos.slice(start, start + size) };
      }
      if ((m = /\/repos\/([^/]+)\/([^/]+)\/branches$/.exec(p))) {
        const names = [...(repoOf(m)?.refs ?? new Map<string, string>())].map(([name, sha]) => ({ name, commit: { sha }, protected: false }));
        const size = Number(req.query.get('per_page') ?? 30);
        const start = (Number(req.query.get('page') ?? 1) - 1) * size;
        return repoOf(m) ? { json: names.slice(start, start + size) } : NOT_FOUND;
      }
      if ((m = /\/repos\/([^/]+)\/([^/]+)\/git\/ref\/(.+)$/.exec(p))) {
        const repo = repoOf(m);
        if (!repo) return NOT_FOUND;
        const ref = decodeURIComponent(m[3]);
        if (ref.startsWith('heads/')) {
          const sha = repo.refs.get(ref.slice(6));
          if (sha) return { json: { ref: 'refs/' + ref, object: { sha, type: 'commit' } } };
        }
        return NOT_FOUND;
      }
      if ((m = /\/repos\/([^/]+)\/([^/]+)\/git\/trees\/([^/]+)$/.exec(p))) {
        const entries = repoOf(m)?.trees.get(m[3]);
        if (!entries) return NOT_FOUND;
        const out = req.query.has('recursive')
          ? entries
          : entries.filter((e) => !e.path.includes('/'));
        const truncated = Boolean(repoOf(m)?.truncatedTrees) && req.query.has('recursive');
        return { json: { sha: m[3], tree: out, truncated } };
      }
      if ((m = /\/repos\/([^/]+)\/([^/]+)\/git\/blobs\/([^/]+)$/.exec(p))) {
        const bytes = repoOf(m)?.blobs.get(m[3]);
        if (!bytes) return NOT_FOUND;
        const b64 = bytes.toString('base64');
        const content = (b64.match(/.{1,60}/g) ?? []).join('\n') + '\n';
        return { json: { sha: m[3], size: bytes.length, encoding: 'base64', content } };
      }
      if ((m = /\/repos\/([^/]+)\/([^/]+)\/git\/commits\/([^/]+)$/.exec(p))) {
        const tree = repoOf(m)?.commitTrees.get(m[3]);
        if (!tree) return NOT_FOUND;
        return { json: { sha: m[3], tree: { sha: tree }, parents: [] } };
      }
      if ((m = /\/repos\/([^/]+)\/([^/]+)$/.exec(p))) {
        const repo = repoOf(m);
        if (!repo) return NOT_FOUND;
        return {
          json: {
            id: 1,
            name: repo.name,
            full_name: repo.fullName,
            owner: { login: repo.owner },
            private: repo.private,
            default_branch: repo.defaultBranch,
          },
        };
      }
    } else if (req.method === 'POST') {
      if ((m = /\/repos\/([^/]+)\/([^/]+)\/git\/blobs$/.exec(p))) {
        const repo = repoOf(m);
        if (!repo) return NOT_FOUND;
        const b = JSON.parse(req.body) as { content: string; encoding: string };
        const bytes = Buffer.from(b.content, b.encoding === 'base64' ? 'base64' : 'utf8');
        const sha = gitBlobSha(bytes);
        repo.blobs.set(sha, bytes);
        this.createdBlobs.push({ repo: repo.fullName, content: b.content, encoding: b.encoding });
        return { status: 201, json: { sha, url: '' } };
      }
      if ((m = /\/repos\/([^/]+)\/([^/]+)\/git\/trees$/.exec(p))) {
        const repo = repoOf(m);
        if (!repo) return NOT_FOUND;
        const b = JSON.parse(req.body) as { base_tree?: string; tree: CreatedTree['tree'] };
        const sha = sha1Hex('newtree:' + req.body);
        this.createdTrees.push({ repo: repo.fullName, sha, base_tree: b.base_tree, tree: b.tree });
        const files = new Map<string, TreeEntry>();
        for (const e of (b.base_tree ? repo.trees.get(b.base_tree) : undefined) ?? []) {
          if (e.type === 'blob') files.set(e.path, e);
        }
        for (const e of b.tree) {
          if (e.sha === null) files.delete(e.path);
          else if (e.type !== 'tree') {
            files.set(e.path, {
              path: e.path,
              mode: e.mode,
              type: 'blob',
              sha: e.sha,
              size: repo.blobs.get(e.sha)?.length,
            });
          }
        }
        const entries: TreeEntry[] = [...files.values()];
        const dirs = new Set<string>();
        for (const path of files.keys()) {
          const parts = path.split('/');
          for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
        }
        for (const dir of dirs) {
          entries.push({
            path: dir,
            mode: '040000',
            type: 'tree',
            sha: sha1Hex(`dir:${repo.fullName}:${dir}:${sha}`),
          });
        }
        entries.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
        repo.trees.set(sha, entries);
        return { status: 201, json: { sha, tree: [], truncated: false } };
      }
      if ((m = /\/repos\/([^/]+)\/([^/]+)\/git\/refs$/.exec(p))) {
        const repo = repoOf(m);
        if (!repo) return NOT_FOUND;
        const b = JSON.parse(req.body) as { ref: string; sha: string };
        if (!b.ref.startsWith('refs/heads/')) {
          return { status: 422, json: { message: 'Invalid reference', documentation_url: DOC_URL } };
        }
        const branch = b.ref.slice('refs/heads/'.length);
        if (repo.refs.has(branch)) {
          return {
            status: 422,
            json: { message: 'Reference already exists', documentation_url: DOC_URL },
          };
        }
        repo.refs.set(branch, b.sha);
        this.createdRefs.push({ repo: repo.fullName, ref: b.ref, sha: b.sha });
        return { status: 201, json: { ref: b.ref, object: { sha: b.sha, type: 'commit' } } };
      }
      if ((m = /\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(p))) {
        const repo = repoOf(m);
        if (!repo) return NOT_FOUND;
        const b = JSON.parse(req.body) as {
          title: string;
          head: string;
          base: string;
          body: string;
        };
        this.createdPulls.push({
          repo: repo.fullName,
          title: b.title,
          head: b.head,
          base: b.base,
          body: b.body,
        });
        const number = this.createdPulls.filter((x) => x.repo === repo.fullName).length;
        return {
          status: 201,
          json: { number, html_url: 'https://github.com/' + repo.fullName + '/pull/' + number },
        };
      }
      if ((m = /\/repos\/([^/]+)\/([^/]+)\/git\/commits$/.exec(p))) {
        const repo = repoOf(m);
        if (!repo) return NOT_FOUND;
        const b = JSON.parse(req.body) as { message: string; tree: string; parents: string[] };
        const sha = sha1Hex('newcommit:' + req.body);
        repo.commitTrees.set(sha, b.tree);
        const treeEntries = repo.trees.get(b.tree);
        if (treeEntries) repo.trees.set(sha, treeEntries);
        this.createdCommits.push({
          repo: repo.fullName,
          sha,
          message: b.message,
          tree: b.tree,
          parents: b.parents,
        });
        return {
          status: 201,
          json: { sha, tree: { sha: b.tree }, parents: b.parents.map((s) => ({ sha: s })) },
        };
      }
    } else if (req.method === 'PATCH') {
      if ((m = /\/repos\/([^/]+)\/([^/]+)\/git\/refs\/(.+)$/.exec(p))) {
        const repo = repoOf(m);
        if (!repo) return NOT_FOUND;
        const ref = decodeURIComponent(m[3]);
        const b = JSON.parse(req.body) as { sha: string };
        repo.refs.set(ref.replace(/^heads\//, ''), b.sha);
        this.refUpdates.push({ repo: repo.fullName, ref, sha: b.sha });
        return { json: { ref: 'refs/' + ref, object: { sha: b.sha, type: 'commit' } } };
      }
    }
    return NOT_FOUND;
  }
}
