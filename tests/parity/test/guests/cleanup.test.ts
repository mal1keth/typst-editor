import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addCollaborator,
  createGuest,
  createProject,
  createShareLink,
  createUser,
  openDb,
  projectDir,
  type Db,
} from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const DAY = 86400000;
const MIN = 60000;
const T = 60000;

const isoAgo = (ms: number): string => new Date(Date.now() - ms).toISOString();
const sqliteAgo = (ms: number): string => new Date(Date.now() - ms).toISOString().slice(0, 19).replace("T", " ");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil(cond: () => boolean, ms = 20000, step = 200): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(step);
  }
  throw new Error("waitUntil timed out");
}

function setTimes(db: Db, id: string, lastSeen: string | null, created: string): void {
  db.prepare("UPDATE users SET last_seen_at = ?, created_at = ? WHERE id = ?").run(lastSeen, created, id);
}
function exists(db: Db, id: string): boolean {
  return db.prepare("SELECT 1 FROM users WHERE id = ?").get(id) !== undefined;
}
function history(db: Db, p: string, u: string): string {
  const id = randomUUID();
  db.prepare("INSERT INTO edit_history (id, project_id, user_id, group_id) VALUES (?, ?, ?, ?)").run(id, p, u, randomUUID());
  return id;
}
function historyUser(db: Db, h: string): string | null {
  const row = db.prepare("SELECT user_id FROM edit_history WHERE id = ?").get(h) as { user_id: string | null };
  return row.user_id;
}
function addFile(db: Db, project: string): void {
  db.prepare("INSERT INTO project_files (id, project_id, path) VALUES (?, ?, ?)").run(randomUUID(), project, "main.typ");
}

describe("deleteStaleGuests", () => {
  let prep: TestServer;
  let server: TestServer;
  let db: Db;
  const ids: Record<string, string> = {};
  let p1 = "";
  let p2 = "";
  let p29 = "";
  let pl = "";
  let doomedProject = "";
  let otherProject = "";
  let doomedLink = "";
  let otherLink = "";
  let hDoomedOnOther = "";
  let hOther = "";

  const guest = (): string => createGuest(db);
  const real = (name: string, provider = "local"): string => createUser(db, name, { authProvider: provider });

  beforeAll(async () => {
    prep = await startServer();
    await prep.stop();
    db = openDb(prep);

    const g31 = guest();
    setTimes(db, g31, isoAgo(31 * DAY), sqliteAgo(40 * DAY));
    p1 = createProject(prep, db, g31, { "main.typ": "= One" });
    p2 = createProject(prep, db, g31, { "main.typ": "= Two", "sub/x.typ": "x" });

    const g29 = guest();
    setTimes(db, g29, isoAgo(29 * DAY), sqliteAgo(40 * DAY));
    p29 = createProject(prep, db, g29, { "main.typ": "= g29" });

    const local = real("Local");
    setTimes(db, local, isoAgo(365 * DAY), sqliteAgo(400 * DAY));
    pl = createProject(prep, db, local, { "main.typ": "= L" });
    const gh = real("Gh", "github");
    setTimes(db, gh, null, sqliteAgo(365 * DAY));
    const sys = real("Templates", "system");
    setTimes(db, sys, null, sqliteAgo(365 * DAY));

    const nullOld = guest();
    setTimes(db, nullOld, null, sqliteAgo(31 * DAY));
    const nullYoung = guest();
    setTimes(db, nullYoung, null, sqliteAgo(29 * DAY));

    const recent = guest();
    setTimes(db, recent, isoAgo(DAY), sqliteAgo(365 * DAY));

    const isoOver = guest();
    setTimes(db, isoOver, isoAgo(30 * DAY + 10 * MIN), sqliteAgo(DAY));
    const isoUnder = guest();
    setTimes(db, isoUnder, isoAgo(30 * DAY - 10 * MIN), sqliteAgo(DAY));
    const sqliteOver = guest();
    setTimes(db, sqliteOver, null, sqliteAgo(30 * DAY + 10 * MIN));
    const sqliteUnder = guest();
    setTimes(db, sqliteUnder, null, sqliteAgo(30 * DAY - 10 * MIN));

    const failing = guest();
    db.prepare("UPDATE users SET auth_provider_id = '!!000-failing' WHERE id = ?").run(failing);
    setTimes(db, failing, isoAgo(31 * DAY), sqliteAgo(40 * DAY));
    db.exec(
      `CREATE TRIGGER parity_block_delete BEFORE DELETE ON users WHEN OLD.id = '${failing}' BEGIN SELECT RAISE(ABORT, 'disk on fire'); END`,
    );

    const doomed = guest();
    setTimes(db, doomed, isoAgo(45 * DAY), sqliteAgo(50 * DAY));
    const other = real("Other");
    const third = real("Third");
    doomedProject = createProject(prep, db, doomed, { "main.typ": "= D" });
    otherProject = createProject(prep, db, other, { "main.typ": "= O" });
    addFile(db, doomedProject);
    addFile(db, otherProject);
    addCollaborator(db, otherProject, doomed, "write");
    doomedLink = createShareLink(db, otherProject, doomed);
    db.prepare(
      "INSERT INTO collaborators (id, project_id, user_id, permission, added_via_share_link) VALUES (?, ?, ?, 'read', (SELECT id FROM share_links WHERE token = ?))",
    ).run(randomUUID(), otherProject, third, doomedLink);
    hDoomedOnOther = history(db, otherProject, doomed);
    hOther = history(db, otherProject, other);
    otherLink = createShareLink(db, otherProject, other);
    addCollaborator(db, doomedProject, other, "read");
    history(db, doomedProject, other);

    Object.assign(ids, {
      g31, g29, local, gh, sys, nullOld, nullYoung, recent, isoOver, isoUnder,
      sqliteOver, sqliteUnder, failing, doomed, other, third,
    });

    server = await startServer({
      dataDir: prep.dataDir,
      env: { GUEST_CLEANUP_FIRST_RUN_MS: "500", GUEST_CLEANUP_INTERVAL_MS: "2000" },
    });
    await waitUntil(() => ["g31", "nullOld", "isoOver", "sqliteOver", "doomed"].every((k) => !exists(db, ids[k]!)));
    await waitUntil(
      () => [p1, p2, doomedProject].every((p) => !existsSync(projectDir(server, p))),
      10000,
      100,
    );
  }, T);

  afterAll(async () => {
    db?.close();
    await stopAll();
  }, T);

  it("deletes a guest idle 31 days with their projects and directories", async () => {
    expect(exists(db, ids.g31!)).toBe(false);
    expect(db.prepare("SELECT id FROM projects WHERE id IN (?, ?)").all(p1, p2)).toEqual([]);
    await waitUntil(() => !existsSync(projectDir(server, p1)), 10000, 100);
    await waitUntil(() => !existsSync(projectDir(server, p2)), 10000, 100);
  }, T);

  it("keeps a guest idle 29 days", () => {
    expect(exists(db, ids.g29!)).toBe(true);
    expect(existsSync(projectDir(server, p29))).toBe(true);
  }, T);

  it("keeps real users and the system user idle a year", () => {
    expect(exists(db, ids.local!)).toBe(true);
    expect(exists(db, ids.gh!)).toBe(true);
    expect(exists(db, ids.sys!)).toBe(true);
    expect(existsSync(projectDir(server, pl))).toBe(true);
  }, T);

  it("uses created_at when last_seen_at is null", () => {
    expect(exists(db, ids.nullOld!)).toBe(false);
    expect(exists(db, ids.nullYoung!)).toBe(true);
  }, T);

  it("prefers a recent last_seen_at over an old created_at", () => {
    expect(exists(db, ids.recent!)).toBe(true);
  }, T);

  it("compares ISO and SQLite timestamps as times around the 30-day boundary", () => {
    expect(exists(db, ids.isoOver!)).toBe(false);
    expect(exists(db, ids.sqliteOver!)).toBe(false);
    expect(exists(db, ids.isoUnder!)).toBe(true);
    expect(exists(db, ids.sqliteUnder!)).toBe(true);
  }, T);

  it("deleteUserCascade removes project rows and directories and leaves other users' data", async () => {
    expect(exists(db, ids.doomed!)).toBe(false);
    expect(db.prepare("SELECT id FROM projects WHERE id = ?").get(doomedProject)).toBeUndefined();
    await waitUntil(() => !existsSync(projectDir(server, doomedProject)), 10000, 100);
    expect(db.prepare("SELECT id FROM project_files WHERE project_id = ?").all(doomedProject)).toEqual([]);
    const op = db.prepare("SELECT owner_id FROM projects WHERE id = ?").get(otherProject) as { owner_id: string };
    expect(op.owner_id).toBe(ids.other);
    expect(existsSync(projectDir(server, otherProject))).toBe(true);
    expect(db.prepare("SELECT id FROM project_files WHERE project_id = ?").all(otherProject)).toHaveLength(1);
    expect(
      db.prepare("SELECT user_id, added_via_share_link FROM collaborators WHERE project_id = ?").all(otherProject),
    ).toEqual([{ user_id: ids.third, added_via_share_link: null }]);
    expect(db.prepare("SELECT id FROM share_links WHERE token = ?").get(doomedLink)).toBeUndefined();
    expect(db.prepare("SELECT id FROM share_links WHERE token = ?").get(otherLink)).toBeDefined();
    expect(historyUser(db, hDoomedOnOther)).toBeNull();
    expect(historyUser(db, hOther)).toBe(ids.other);
    expect(exists(db, ids.other!)).toBe(true);
    expect(exists(db, ids.third!)).toBe(true);
  }, T);

  it("keeps going when one guest fails to delete, and counts only real deletions", async () => {
    expect(exists(db, ids.failing!)).toBe(true);
    db.exec("DROP TRIGGER parity_block_delete");
    await waitUntil(() => !exists(db, ids.failing!));
  }, T);

  it("runs again every interval", async () => {
    const next = guest();
    setTimes(db, next, isoAgo(31 * DAY), sqliteAgo(40 * DAY));
    await waitUntil(() => !exists(db, next));
  }, T);
});

describe("startCleanupJob", () => {
  it("does not run at start-up with the default 5-minute delay", async () => {
    const prep2 = await startServer();
    await prep2.stop();
    const db2 = openDb(prep2);
    try {
      const stale = createGuest(db2);
      setTimes(db2, stale, isoAgo(31 * DAY), sqliteAgo(40 * DAY));
      await startServer({ dataDir: prep2.dataDir });
      await sleep(3000);
      expect(exists(db2, stale)).toBe(true);
    } finally {
      db2.close();
      await stopAll();
    }
  }, T);
});
