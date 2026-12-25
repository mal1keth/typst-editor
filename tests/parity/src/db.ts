import BetterSqlite3 from "better-sqlite3";
import { nanoid } from "nanoid";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeStop, type TestServer } from "./server.js";

export type Db = import("better-sqlite3").Database;

export function openDb(server: TestServer): Db {
  const db = new BetterSqlite3(join(server.dataDir, "db.sqlite"));
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  beforeStop(() => db.close());
  return db;
}

type Value = string | number | Buffer | null;

function insert(db: Db, table: string, row: Record<string, Value | boolean | undefined>): void {
  const cols: string[] = [];
  const vals: Value[] = [];
  for (const [k, v] of Object.entries(row)) {
    if (v === undefined) continue;
    cols.push(k);
    vals.push(typeof v === "boolean" ? (v ? 1 : 0) : v);
  }
  db.prepare(
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
  ).run(...vals);
}

export function createUser(
  db: Db,
  displayName = "User",
  opts: {
    authProvider?: string;
    githubLogin?: string;
    githubId?: number;
    email?: string;
    passwordHash?: string;
    lastSeenAt?: string;
    avatarUrl?: string;
    authProviderId?: string;
    githubAccessToken?: string;
  } = {},
): string {
  const id = nanoid();
  const authProvider = opts.authProvider ?? "local";
  let defaultProviderId = id;
  if (authProvider === "email" && opts.email !== undefined) defaultProviderId = opts.email;
  else if (authProvider === "github" && opts.githubId !== undefined) {
    defaultProviderId = String(opts.githubId);
  }
  insert(db, "users", {
    id,
    auth_provider: authProvider,
    auth_provider_id: opts.authProviderId ?? defaultProviderId,
    display_name: displayName,
    github_access_token: opts.githubAccessToken,
    github_login: opts.githubLogin,
    github_id: opts.githubId,
    email: opts.email,
    password_hash: opts.passwordHash,
    last_seen_at: opts.lastSeenAt,
    avatar_url: opts.avatarUrl,
  });
  return id;
}

export function createGuest(db: Db, opts: { lastSeenAt?: string; createdAt?: string } = {}): string {
  const id = nanoid();
  insert(db, "users", {
    id,
    auth_provider: "guest",
    auth_provider_id: nanoid(),
    display_name: "Guest",
    last_seen_at: opts.lastSeenAt,
    created_at: opts.createdAt,
  });
  return id;
}

export function projectDir(server: TestServer, projectId: string): string {
  return join(server.dataDir, "projects", projectId);
}

export function createProject(
  server: TestServer,
  db: Db,
  ownerId: string,
  files: Record<string, string | Buffer> = { "main.typ": "= Hello" },
  opts: {
    name?: string;
    isTemplate?: boolean;
    templateSlug?: string;
    templateCategory?: string;
    templateDescription?: string;
    templateOrder?: number;
    templateUpdated?: string;
    mainFile?: string;
    githubRepoFullName?: string;
    githubBranch?: string;
    githubLastSyncSha?: string;
  } = {},
): string {
  const id = nanoid();
  insert(db, "projects", {
    id,
    name: opts.name ?? "P",
    owner_id: ownerId,
    is_template: opts.isTemplate,
    template_slug: opts.templateSlug,
    template_category: opts.templateCategory,
    template_description: opts.templateDescription,
    template_order: opts.templateOrder,
    template_updated: opts.templateUpdated,
    main_file: opts.mainFile,
    github_repo_full_name: opts.githubRepoFullName,
    github_branch: opts.githubBranch,
    github_last_sync_sha: opts.githubLastSyncSha,
  });
  const dir = projectDir(server, id);
  mkdirSync(dir, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return id;
}

export function addCollaborator(
  db: Db,
  projectId: string,
  userId: string,
  permission: "read" | "write" | "admin",
): void {
  insert(db, "collaborators", { id: nanoid(), project_id: projectId, user_id: userId, permission });
}

export function createShareLink(
  db: Db,
  projectId: string,
  createdBy: string,
  opts: {
    permission?: "read" | "write";
    isActive?: boolean;
    expiresAt?: string | null;
    maxUses?: number | null;
    useCount?: number;
  } = {},
): string {
  const token = nanoid(32);
  insert(db, "share_links", {
    id: nanoid(),
    project_id: projectId,
    token,
    permission: opts.permission ?? "read",
    created_by: createdBy,
    is_active: opts.isActive ?? true,
    expires_at: opts.expiresAt ?? null,
    max_uses: opts.maxUses ?? null,
    use_count: opts.useCount ?? 0,
  });
  return token;
}
