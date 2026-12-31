import { readFileSync } from "node:fs";
import { join } from "node:path";
import { authCookie } from "./auth.js";
import { createUser, openDb, projectDir, type Db } from "./db.js";
import { forgetDocuments, startServer, type StartOptions, type TestServer } from "./server.js";

/** A server, its database and a signed-in owner. */
export interface World {
  server: TestServer;
  db: Db;
  ownerId: string;
  cookie: string;
}

export async function startWorld(opts: StartOptions = {}): Promise<World> {
  const server = await startServer(opts);
  const db = openDb(server);
  const ownerId = createUser(db, "Owner");
  return { server, db, ownerId, cookie: await authCookie(ownerId) };
}

/** The document timers: the save debounce, and how long a document stays in memory after its last socket. */
export interface Timers {
  saveMs: number;
  gcMs: number;
}
/** Short save and GC delays, so a test need not wait 5 s or 60 s. */
export const FAST: Timers = { saveMs: 200, gcMs: 200 };
/** Long enough that nothing is saved or dropped during a test. */
export const SLOW: Timers = { saveMs: 60_000, gcMs: 60_000 };

export const timerEnv = (t: Timers): Record<string, string> => ({
  YJS_SAVE_DEBOUNCE_MS: String(t.saveMs),
  YJS_GC_MS: String(t.gcMs),
});

/** A crash of the machine: the server is killed; its documents, unsaved changes included, go with it. */
export async function down(w: World): Promise<void> {
  await w.server.stop("SIGKILL");
  forgetDocuments(w.server);
}

/** The server comes back on the same port and data dir, with these timers. */
export async function up(w: World, timers: Timers): Promise<void> {
  const { dataDir, port, env } = w.server;
  w.server = await startServer({ dataDir, port, env: { ...env, ...timerEnv(timers) } });
}

/** The file as it is on disk, or null. */
export function disk(w: World, projectId: string, file = "main.typ"): string | null {
  try {
    return readFileSync(join(projectDir(w.server, projectId), file), "utf8");
  } catch {
    return null;
  }
}

/** A server with the real budgets (D-224) and these YJS_TEST_LIMITS. */
export const limitedWorld = (limits: string[], env: Record<string, string> = {}): Promise<World> =>
  startWorld({
    realBudgets: true,
    env: { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "60000", YJS_TEST_LIMITS: limits.join(","), ...env },
  });
