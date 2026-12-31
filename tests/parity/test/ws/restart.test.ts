// D-512: over a restart of the server an open tab goes on where it was: the same document (lineage),
// nothing doubled, nothing lost, no notice, undo still works. The real web client runs against a
// server that is killed (kill -9) or stopped (as a deploy does) and started again on its data dir.
// RESTART_FUZZ_SEEDS=<n> runs that many random runs (3 by default, 5 to 15 s each).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createProject, projectDir } from "../../src/db.js";
import { stopAll } from "../../src/server.js";
import { closeClients, edit, full, loadWebClient, openClient, shim, type, type Client, type ClientModule } from "../../src/web-client.js";
import { serverText, until } from "../../src/ws.js";
import { disk, SLOW, startWorld, timerEnv, up, type Timers, type World } from "../../src/world.js";
import { sleep } from "../../src/util.js";

const FILE = "main.typ";
const RECONNECT_WAIT_MS = 10_000;
const QUICK: Timers = { saveMs: 200, gcMs: 60_000 };
const SIGNALS = ["SIGKILL", "SIGTERM"] as const;

let client: ClientModule;
beforeAll(async () => {
  client = await loadWebClient();
});
afterEach(async () => {
  closeClients();
  shim.reset();
  vi.restoreAllMocks();
  await stopAll();
});

const textOf = (c: Client) => c.collab.ytext.toString();
const lineageOf = (c: Client) => c.collab.ws?.received.find((m) => m.type === "sync")?.lineage;
const synced = (c: Client) => c.collab.ws?.readyState === 1 && c.collab.ws.log.includes("handled:sync");
const write = (w: World, projectId: string, text: string) => writeFileSync(join(projectDir(w.server, projectId), FILE), text);

async function open(w: World, projectId: string, tabs: number): Promise<Client[]> {
  const all = Array.from({ length: tabs }, () => openClient(w.server, projectId, { cookie: w.cookie }));
  await until(() => all.every(synced), "first syncs");
  return all;
}

/** Every tab is connected with nothing unsaved, and tabs, server and disk have one text. */
async function settled(w: World, projectId: string, tabs: Client[], text?: string): Promise<void> {
  const same = async () => {
    const now = textOf(tabs[0]!);
    return (
      tabs.every((t) => synced(t) && !client.hasUnsavedChanges(t.collab) && textOf(t) === now) &&
      disk(w, projectId) === now &&
      (text === undefined || now === text) &&
      (await serverText(w.server, projectId, FILE, { cookie: w.cookie })) === now
    );
  };
  const deadline = Date.now() + 20_000;
  while (!(await same())) {
    if (Date.now() > deadline) {
      expect({ tabs: tabs.map(textOf), disk: disk(w, projectId) }).toEqual({ tabs: tabs.map(() => text), disk: text });
      throw new Error("the tabs stay unsaved or apart");
    }
    await sleep(100);
  }
}

describe.each(SIGNALS)("an open document over a restart (%s)", (signal) => {
  it.each([1, 2])("%i open: typing not saved yet and typing while the server is down, once each; undo goes on", async (people) => {
    const warn = vi.spyOn(console, "warn");
    const w = await startWorld({ env: timerEnv(SLOW) });
    const projectId = createProject(w.server, w.db, w.ownerId, { [FILE]: "Hello world" });
    const tabs = await open(w, projectId, people);
    const [a, b = a] = tabs as [Client, Client?];
    const undo = new Y.UndoManager(full(a.collab).ytext, { captureTimeout: 0 });
    type(a.collab, 0, "A");
    await until(() => tabs.every((t) => textOf(t) === "AHello world"), "both see A");
    type(b.collab, 12, "B");
    await until(() => tabs.every((t) => textOf(t) === "AHello worldB"), "both see B");
    await sleep(200); // sent, not saved
    const lineage = lineageOf(a);

    await w.server.stop(signal);
    await until(() => tabs.every((t) => !t.collab.connected), "the tabs see it");
    edit(a.collab, 1, 6, "Bye");
    await up(w, QUICK);
    await settled(w, projectId, tabs, "ABye worldB");
    for (const t of tabs) {
      expect(lineageOf(t)).toBe(lineage);
      expect({ remounts: t.replaced.filter((s) => s !== "ABye worldB"), over: t.restoredOver }).toEqual({ remounts: [], over: 0 });
    }

    undo.undo();
    await settled(w, projectId, tabs, "AHello worldB");
    undo.undo();
    if (people === 1) undo.undo(); // "B" is its own
    await settled(w, projectId, tabs, people === 1 ? "Hello world" : "Hello worldB");
    expect(warn).not.toHaveBeenCalled();
  });

  it("the file changed outside while the server was down: its text wins, typing done meanwhile stays, once", async () => {
    const w = await startWorld({ env: timerEnv(SLOW) });
    const projectId = createProject(w.server, w.db, w.ownerId, { [FILE]: "Hello world" });
    const tabs = await open(w, projectId, 2);
    type(tabs[0]!.collab, 0, "A");
    await until(() => textOf(tabs[1]!) === "AHello world", "B sees A");
    await sleep(200);
    await w.server.stop(signal);
    await until(() => tabs.every((t) => !t.collab.connected), "the tabs see it");
    type(tabs[1]!.collab, 12, "!");
    write(w, projectId, "Hello outside world");
    await up(w, QUICK);
    await settled(w, projectId, tabs, "Hello outside world!");
  });

  it("a large document, nobody has typed yet: two people type while the server is down", async () => {
    const text = Array.from({ length: 20_000 }, (_, i) => `Line ${i} of a long document.\n`).join("");
    const w = await startWorld({ env: timerEnv(QUICK) });
    const projectId = createProject(w.server, w.db, w.ownerId, { [FILE]: text });
    const tabs = await open(w, projectId, 2);
    await w.server.stop(signal);
    await until(() => tabs.every((t) => !t.collab.connected), "the tabs see it");
    type(tabs[0]!.collab, 0, "A");
    type(tabs[1]!.collab, text.length, "B");
    await up(w, QUICK);
    await settled(w, projectId, tabs, `A${text}B`);
  });
});

/** A small seeded generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("random typing, restarts and outside changes", () => {
  const seeds = Array.from({ length: Number(process.env.RESTART_FUZZ_SEEDS ?? 3) }, (_, i) => i + 1);
  it.each(seeds)("seed %i: every edit once", async (seed) => {
    const random = rng(seed);
    const below = (n: number) => Math.floor(random() * n);
    const timers = (): Timers => ({ saveMs: [50, 200, 1000][below(3)]!, gcMs: [100, 60_000][below(2)]! });
    // Half of the runs have no outside changes: nothing at all may be lost in them.
    const outside = seed % 2 === 0;
    const log: string[] = [];
    const w = await startWorld({ env: timerEnv(timers()) });
    const projectId = createProject(w.server, w.db, w.ownerId, { [FILE]: "Hello world" });
    const tabs = await open(w, projectId, 1 + below(3));

    /** What is typed: one character of its own each time, so that an outside change (put in letter by letter) splits none. */
    const token = (n: number) => String.fromCharCode(0x4e00 + n);
    /** Typed and not deleted; `maybe`: an outside change may have removed it, or brought it back. */
    const live = new Set<string>([token(0)]);
    const deleted = new Set<string>();
    const maybe = new Set<string>();
    let n = 0;
    /** While the tabs have not seen an outside change, they only type: it may have written anew what they would delete. */
    let unseen = false;
    const act = () => {
      const i = below(tabs.length);
      const { collab } = tabs[i]!;
      const text = collab.ytext.toString();
      const tokens = [...text.matchAll(/[\u4e00-\u5fff]/g)];
      if (!unseen && tokens.length > 3 && random() < 0.25) {
        const t = tokens[below(tokens.length)]!;
        edit(collab, t.index, t.index + t[0].length, "");
        live.delete(t[0]);
        deleted.add(t[0]);
        log.push(`tab ${i} deletes ${t[0]}`);
      } else {
        const marks = [0, text.length, ...tokens.map((t) => t.index)];
        const typed = token(++n);
        type(collab, marks[below(marks.length)]!, typed);
        live.add(typed);
        log.push(`tab ${i} types ${typed}`);
      }
    };
    const typeFor = async (steps: number) => {
      for (let i = 0; i < steps; i++) {
        act();
        if (random() < 0.1) tabs[below(tabs.length)]!.collab.ws?.terminate();
        await sleep(below(80));
      }
    };

    // The state of a document that nobody ever changed is not kept when it is idle.
    type(tabs[0]!.collab, 0, token(0));
    expect(await client.whenSaved(tabs[0]!.collab, 5000)).toBe(true);
    for (let round = 0; round < 3; round++) {
      await typeFor(5 + below(25));
      const signal = SIGNALS[below(2)]!;
      log.push(signal);
      await w.server.stop(signal);
      if (outside && random() < 0.7) {
        const now = disk(w, projectId)!;
        const at = below(2) * now.length;
        const added = String(round);
        write(w, projectId, now.slice(0, at) + added + now.slice(at));
        unseen = true;
        log.push(`outside: ${added} at ${at} of ${now}`);
        // What the disk did not have may be gone; what a tab deleted meanwhile may be back.
        for (const t of live) if (!now.includes(t)) maybe.add(t);
        for (const t of deleted) maybe.add(t);
      }
      await typeFor(below(6));
      await up(w, timers());
      if (unseen || random() < 0.5) await until(() => tabs.every(synced), "back", RECONNECT_WAIT_MS * 2);
      unseen = false;
    }
    await settled(w, projectId, tabs).catch((e: unknown) => {
      throw new Error(`${String(e)}\n${log.join("\n")}`);
    });
    const text = textOf(tabs[0]!);
    const count = (s: string) => text.split(s).length - 1;
    const why = `${log.join("\n")}\nleft: ${text}`;
    expect(count("Hello world"), why).toBe(1);
    for (const t of new Set([...live, ...deleted])) {
      if (maybe.has(t)) expect(count(t), `${t}\n${why}`).toBeLessThanOrEqual(1);
      else expect(count(t), `${t}\n${why}`).toBe(live.has(t) ? 1 : 0);
    }
    for (const t of tabs) expect(t.restoredOver, why).toBe(0);
    expect(shim.sockets.filter((s) => s.closeCode === 1008).length, why).toBe(0);
  }, 120_000);
});
