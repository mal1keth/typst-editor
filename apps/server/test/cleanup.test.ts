import { describe, it, expect, vi, afterEach } from "vitest";
import { existsSync } from "node:fs";
import { eq, inArray } from "drizzle-orm";
import { db, schema } from "../src/db/index.js";
import { resolveProjectPath } from "../src/lib/storage.js";
import { deleteStaleGuests, startCleanupJob } from "../src/lib/cleanup.js";
import * as users from "../src/lib/users.js";
import { createGuest, createProject, createUser } from "./helpers.js";

// Wrap deleteUserRows so a test can make it fail for a chosen user, or act
// between two deletions; every other call goes to the real function.
vi.mock("../src/lib/users.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/users.js")>();
  return { ...actual, deleteUserRows: vi.fn(actual.deleteUserRows) };
});

const NOW = new Date("2026-12-04T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/** ISO string, the format the auth middleware writes to last_seen_at. */
function isoAgo(ms: number): string {
  return new Date(NOW.getTime() - ms).toISOString();
}

/** SQLite datetime('now') format ("YYYY-MM-DD HH:MM:SS", UTC), as in created_at. */
function sqliteAgo(ms: number): string {
  return new Date(NOW.getTime() - ms).toISOString().slice(0, 19).replace("T", " ");
}

async function setTimes(userId: string, times: { lastSeenAt?: string | null; createdAt?: string }) {
  await db.update(schema.users).set(times).where(eq(schema.users.id, userId));
}

async function userExists(userId: string): Promise<boolean> {
  const rows = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, userId));
  return rows.length === 1;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("deleteStaleGuests", () => {
  it("deletes a guest idle 31 days with their projects and directories", async () => {
    const guest = await createGuest();
    const p1 = await createProject(guest);
    const p2 = await createProject(guest, { "main.typ": "= Two", "sub/x.typ": "x" });
    await setTimes(guest, { lastSeenAt: isoAgo(31 * DAY_MS), createdAt: sqliteAgo(40 * DAY_MS) });
    expect(existsSync(resolveProjectPath(p1))).toBe(true);

    const deleted = await deleteStaleGuests(NOW);

    expect(deleted).toBe(1);
    expect(await userExists(guest)).toBe(false);
    const rows = await db
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(inArray(schema.projects.id, [p1, p2]));
    expect(rows).toEqual([]);
    expect(existsSync(resolveProjectPath(p1))).toBe(false);
    expect(existsSync(resolveProjectPath(p2))).toBe(false);
  });

  it("keeps a guest idle 29 days", async () => {
    const guest = await createGuest();
    const project = await createProject(guest);
    await setTimes(guest, { lastSeenAt: isoAgo(29 * DAY_MS), createdAt: sqliteAgo(40 * DAY_MS) });

    expect(await deleteStaleGuests(NOW)).toBe(0);
    expect(await userExists(guest)).toBe(true);
    expect(existsSync(resolveProjectPath(project))).toBe(true);
  });

  it("keeps real users and the system user idle a year", async () => {
    const local = await createUser("Local");
    const github = await createUser("Gh", { authProvider: "github" });
    const system = await createUser("Templates", { authProvider: "system" });
    const project = await createProject(local);
    await setTimes(local, { lastSeenAt: isoAgo(365 * DAY_MS), createdAt: sqliteAgo(400 * DAY_MS) });
    await setTimes(github, { lastSeenAt: null, createdAt: sqliteAgo(365 * DAY_MS) });
    await setTimes(system, { lastSeenAt: null, createdAt: sqliteAgo(365 * DAY_MS) });

    expect(await deleteStaleGuests(NOW)).toBe(0);
    expect(await userExists(local)).toBe(true);
    expect(await userExists(github)).toBe(true);
    expect(await userExists(system)).toBe(true);
    expect(existsSync(resolveProjectPath(project))).toBe(true);
  });

  it("uses created_at when last_seen_at is null", async () => {
    const old = await createGuest();
    const young = await createGuest();
    await setTimes(old, { lastSeenAt: null, createdAt: sqliteAgo(31 * DAY_MS) });
    await setTimes(young, { lastSeenAt: null, createdAt: sqliteAgo(29 * DAY_MS) });

    expect(await deleteStaleGuests(NOW)).toBe(1);
    expect(await userExists(old)).toBe(false);
    expect(await userExists(young)).toBe(true);
  });

  it("prefers a recent last_seen_at over an old created_at", async () => {
    const guest = await createGuest();
    await setTimes(guest, { lastSeenAt: isoAgo(DAY_MS), createdAt: sqliteAgo(365 * DAY_MS) });

    expect(await deleteStaleGuests(NOW)).toBe(0);
    expect(await userExists(guest)).toBe(true);
  });

  it("compares ISO and SQLite timestamps as times around the 30-day boundary", async () => {
    const isoOver = await createGuest();
    const isoUnder = await createGuest();
    const sqliteOver = await createGuest();
    const sqliteUnder = await createGuest();
    const young = sqliteAgo(DAY_MS);
    await setTimes(isoOver, { lastSeenAt: isoAgo(30 * DAY_MS + MINUTE_MS), createdAt: young });
    await setTimes(isoUnder, { lastSeenAt: isoAgo(30 * DAY_MS - MINUTE_MS), createdAt: young });
    // Same calendar day as the cutoff: as plain strings "YYYY-MM-DD HH:MM:SS"
    // sorts before "YYYY-MM-DDTHH:MM:SS.sssZ" whatever the time, so a string
    // comparison would delete this guest.
    await setTimes(sqliteUnder, { lastSeenAt: null, createdAt: sqliteAgo(30 * DAY_MS - MINUTE_MS) });
    await setTimes(sqliteOver, { lastSeenAt: null, createdAt: sqliteAgo(30 * DAY_MS + MINUTE_MS) });

    expect(await deleteStaleGuests(NOW)).toBe(2);
    expect(await userExists(isoOver)).toBe(false);
    expect(await userExists(sqliteOver)).toBe(false);
    expect(await userExists(isoUnder)).toBe(true);
    expect(await userExists(sqliteUnder)).toBe(true);
  });

  it("keeps a guest idle exactly 30 days", async () => {
    const guest = await createGuest();
    await setTimes(guest, { lastSeenAt: isoAgo(30 * DAY_MS), createdAt: sqliteAgo(40 * DAY_MS) });

    expect(await deleteStaleGuests(NOW)).toBe(0);
    expect(await userExists(guest)).toBe(true);
  });

  it("returns the number of guests deleted", async () => {
    const stale = [await createGuest(), await createGuest(), await createGuest()];
    const fresh = await createGuest();
    for (const id of stale) await setTimes(id, { lastSeenAt: isoAgo(45 * DAY_MS) });
    await setTimes(fresh, { lastSeenAt: isoAgo(2 * DAY_MS) });

    expect(await deleteStaleGuests(NOW)).toBe(3);
    expect(await deleteStaleGuests(NOW)).toBe(0);
    expect(await userExists(fresh)).toBe(true);
  });

  it("keeps going when one guest fails to delete, and counts only real deletions", async () => {
    const failing = await createGuest();
    const others = [await createGuest(), await createGuest()];
    for (const id of [failing, ...others]) await setTimes(id, { lastSeenAt: isoAgo(31 * DAY_MS) });
    const rows = vi.mocked(users.deleteUserRows);
    const real = rows.getMockImplementation()!;
    rows.mockImplementation((tx, id) => {
      if (id === failing) throw new Error("disk on fire");
      return real(tx, id);
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      expect(await deleteStaleGuests(NOW)).toBe(2);
    } finally {
      rows.mockImplementation(real);
    }
    expect(await userExists(failing)).toBe(true);
    for (const id of others) expect(await userExists(id)).toBe(false);
    expect(error).toHaveBeenCalledTimes(1);

    // Clean up the guest left behind so later tests start empty.
    expect(await deleteStaleGuests(NOW)).toBe(1);
  });
});

describe("deleteStaleGuests races", () => {
  it("keeps a guest selected as stale who comes back before their delete", async () => {
    const pair = [await createGuest(), await createGuest()];
    const projects = [await createProject(pair[0]), await createProject(pair[1])];
    for (const id of pair) await setTimes(id, { lastSeenAt: isoAgo(31 * DAY_MS) });
    // Both are selected; while the first is deleted, the other is seen again.
    const rows = vi.mocked(users.deleteUserRows);
    const real = rows.getMockImplementation()!;
    let returned: string | undefined;
    rows.mockImplementation((tx, id) => {
      if (returned === undefined) {
        returned = pair.find((other) => other !== id)!;
        db.update(schema.users).set({ lastSeenAt: NOW.toISOString() }).where(eq(schema.users.id, returned)).run();
      }
      return real(tx, id);
    });

    try {
      expect(await deleteStaleGuests(NOW)).toBe(1);
    } finally {
      rows.mockImplementation(real);
    }
    expect(returned).toBeDefined();
    expect(await userExists(returned!)).toBe(true);
    expect(existsSync(resolveProjectPath(projects[pair.indexOf(returned!)]))).toBe(true);
    // Deleted through the race check, not by skipping deleteUserRows' caller.
    expect(rows).toHaveBeenCalledTimes(1);
  });

  it("skips a guest selected as stale whose account is gone before their delete", async () => {
    const pair = [await createGuest(), await createGuest()];
    for (const id of pair) await setTimes(id, { lastSeenAt: isoAgo(31 * DAY_MS) });
    // While the first is deleted, the other is claimed (its row deleted).
    const rows = vi.mocked(users.deleteUserRows);
    const real = rows.getMockImplementation()!;
    let claimed: string | undefined;
    rows.mockImplementation((tx, id) => {
      if (claimed === undefined) {
        claimed = pair.find((other) => other !== id)!;
        real(tx, claimed);
      }
      return real(tx, id);
    });
    const error = vi.spyOn(console, "error");

    try {
      expect(await deleteStaleGuests(NOW)).toBe(1);
    } finally {
      rows.mockImplementation(real);
    }
    for (const id of pair) expect(await userExists(id)).toBe(false);
    expect(error).not.toHaveBeenCalled();
  });
});

describe("startCleanupJob", () => {
  it("runs first after 5 minutes, then every 24 hours, unref'ed, logging errors", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    vi.setSystemTime(NOW);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const select = vi.spyOn(db, "select");

    const timer = startCleanupJob();
    expect(timer.hasRef()).toBe(false);

    const guest = await createGuest();
    await setTimes(guest, { lastSeenAt: isoAgo(31 * DAY_MS) });

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
    expect(await userExists(guest)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(await userExists(guest)).toBe(false);

    // A failing run is logged, not thrown, and the next day's run still happens.
    select.mockImplementationOnce(() => {
      throw new Error("db gone");
    });
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(error).toHaveBeenCalled();

    const next = await createGuest();
    await setTimes(next, { lastSeenAt: isoAgo(31 * DAY_MS) });
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(await userExists(next)).toBe(false);

    vi.clearAllTimers();
    log.mockRestore();
  });
});
