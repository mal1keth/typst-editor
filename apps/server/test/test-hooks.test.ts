import { describe, it, expect, afterEach, beforeAll, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import { envInt, envUrl } from "../src/lib/env.js";
import {
  _resetThumbnailsForTests,
  _thumbnailsIdleForTests,
  scheduleThumbnail,
  thumbnailFile,
} from "../src/lib/thumbnails.js";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import WsWebSocket from "ws";
import * as Y from "yjs";
import { authCookie, createProject, createUser } from "./helpers.js";

const VARS = ["TEST_HOOK_INT", "TEST_HOOK_URL", "GITHUB_OAUTH_URL"];
const saved: Record<string, string | undefined> = {};
for (const v of VARS) saved[v] = process.env[v];

afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
});

describe("envInt", () => {
  it("falls back when unset", () => {
    delete process.env.TEST_HOOK_INT;
    expect(envInt("TEST_HOOK_INT", 9)).toBe(9);
  });
  it("parses valid integers", () => {
    process.env.TEST_HOOK_INT = "250";
    expect(envInt("TEST_HOOK_INT", 9)).toBe(250);
    process.env.TEST_HOOK_INT = " 7 ";
    expect(envInt("TEST_HOOK_INT", 9)).toBe(7);
  });
  it("falls back on invalid values", () => {
    for (const bad of ["-1", "1.5", "abc", ""]) {
      process.env.TEST_HOOK_INT = bad;
      expect(envInt("TEST_HOOK_INT", 9)).toBe(9);
    }
  });
});

describe("envUrl", () => {
  it("falls back when unset or empty", () => {
    delete process.env.TEST_HOOK_URL;
    expect(envUrl("TEST_HOOK_URL", "https://x.test")).toBe("https://x.test");
    process.env.TEST_HOOK_URL = "";
    expect(envUrl("TEST_HOOK_URL", "https://x.test")).toBe("https://x.test");
  });
  it("strips trailing slashes", () => {
    process.env.TEST_HOOK_URL = "http://127.0.0.1:9/";
    expect(envUrl("TEST_HOOK_URL", "https://x.test")).toBe("http://127.0.0.1:9");
  });
});

describe("GITHUB_OAUTH_URL", () => {
  it("is used for the login redirect", async () => {
    process.env.GITHUB_OAUTH_URL = "http://127.0.0.1:9";
    const res = await app.request("/api/auth/github");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toMatch(/^http:\/\/127\.0\.0\.1:9\/login\/oauth\/authorize\?/);
  });
});

describe("THUMBNAIL_DEBOUNCE_MS", () => {
  let tmp = "";
  let owner = "";
  let slugN = 0;

  beforeAll(async () => {
    owner = await createUser("Debounce owner");
  });

  afterEach(() => {
    _resetThumbnailsForTests();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = "";
  });

  /** A template project plus a fake Typst binary; returns the slug and the render marker file. */
  async function setup(): Promise<{ slug: string; marker: string }> {
    tmp = mkdtempSync(join(tmpdir(), "debounce-"));
    const marker = join(tmp, "rendered");
    const bin = join(tmp, "typst");
    writeFileSync(
      bin,
      `#!/usr/bin/env node\nconst fs = require("fs");\nfs.writeFileSync(${JSON.stringify(marker)}, "x");\nfs.writeFileSync(process.argv[process.argv.length - 1], "fake png");\n`,
    );
    chmodSync(bin, 0o755);
    vi.stubEnv("TYPST_BIN", bin);
    vi.stubEnv("TYPST_FONT_DIR", join(tmp, "fonts"));
    await db.delete(schema.projectFiles);
    await db.delete(schema.projects);
    const slug = `debounce-${++slugN}`;
    await createProject(owner, { "main.typ": "= Hello" }, {
      name: "Debounce",
      isTemplate: true,
      templateSlug: slug,
      templateCategory: "legal",
      templateDescription: "",
      templateOrder: 1,
      templateUpdated: "2026-12",
    });
    return { slug, marker };
  }

  it("uses the env value as the default delay", async () => {
    const { slug, marker } = await setup();
    vi.stubEnv("THUMBNAIL_DEBOUNCE_MS", "250");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    scheduleThumbnail(slug);
    vi.advanceTimersByTime(249);
    await _thumbnailsIdleForTests();
    expect(existsSync(marker)).toBe(false);
    vi.advanceTimersByTime(1);
    await _thumbnailsIdleForTests();
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(thumbnailFile(slug))).toBe(true);
  });

  it("defaults to 30 000 ms when unset", async () => {
    const { slug, marker } = await setup();
    vi.stubEnv("THUMBNAIL_DEBOUNCE_MS", undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    scheduleThumbnail(slug);
    vi.advanceTimersByTime(29_999);
    await _thumbnailsIdleForTests();
    expect(existsSync(marker)).toBe(false);
    vi.advanceTimersByTime(1);
    await _thumbnailsIdleForTests();
    expect(existsSync(marker)).toBe(true);
  });
});

// The websocket server's four test seams are read when its module loads, so each
// case sets the variable, loads the module afresh and drives a bare socket.
describe("YJS_* websocket test seams", () => {
  let ownerCookie = "";
  let projectId = "";
  const sockets: WsWebSocket[] = [];
  let server: ServerType | null = null;
  let yjs: typeof import("../src/ws/yjs-server.js") | null = null;

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  beforeAll(async () => {
    const owner = await createUser("Seam owner");
    ownerCookie = await authCookie(owner);
    projectId = await createProject(owner, { "main.typ": "Hello world" });
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await sleep(50);
    yjs?._dropAllDocsForTests();
    yjs = null;
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function start(env: Record<string, string>): Promise<number> {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    vi.resetModules();
    const { createYjsWebSocket } = await import("../src/ws/yjs-route.js");
    yjs = await import("../src/ws/yjs-server.js");
    const app = new Hono();
    const { injectWebSocket } = createYjsWebSocket(app);
    const port = await new Promise<number>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
    });
    injectWebSocket(server!);
    return port;
  }

  interface Raw {
    ws: WsWebSocket;
    messages: { type: string; [k: string]: unknown }[];
    closed: Promise<number>;
  }

  function open(port: number): Raw {
    const ws = new WsWebSocket(`ws://127.0.0.1:${port}/ws/yjs/${projectId}/main.typ?v=2`, {
      headers: { Cookie: ownerCookie },
    });
    sockets.push(ws);
    const messages: Raw["messages"] = [];
    ws.on("message", (data) => messages.push(JSON.parse(String(data))));
    const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    return { ws, messages, closed };
  }

  async function waitFor(check: () => boolean, ms: number, label: string): Promise<void> {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
      await sleep(20);
    }
  }

  /** An update appending `text` to the document the socket was synced with. */
  function appendUpdate(raw: Raw, text: string): string {
    const sync = raw.messages.find((m) => m.type === "sync")!;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, new Uint8Array(sync.data as number[]));
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(doc.getText("content").length, text);
    return JSON.stringify({ type: "update", data: Array.from(Y.encodeStateAsUpdate(doc, before)) });
  }

  it("YJS_SAVE_DEBOUNCE_MS sets the save delay", async () => {
    const port = await start({ YJS_SAVE_DEBOUNCE_MS: "100", YJS_GC_MS: "60000" });
    const raw = open(port);
    await waitFor(() => raw.messages.some((m) => m.type === "sync"), 5000, "sync");
    raw.ws.send(appendUpdate(raw, "!"));
    // The default delay is 5 s.
    await waitFor(() => raw.messages.some((m) => m.type === "saved"), 2500, "saved");
  });

  it("YJS_GC_MS sets how long an unused document stays in memory", async () => {
    const port = await start({ YJS_GC_MS: "100" });
    const raw = open(port);
    await waitFor(() => raw.messages.some((m) => m.type === "sync"), 5000, "sync");
    expect(yjs!._openDocKeysForTests()).toHaveLength(1);
    raw.ws.close();
    await raw.closed;
    // The default delay is 60 s.
    await waitFor(() => yjs!._openDocKeysForTests().length === 0, 2500, "dropped");
  });

  it("YJS_RESTORE_WINDOW_MS sets the window in which restores are counted", async () => {
    const port = await start({ YJS_RESTORE_WINDOW_MS: "1" });
    const raw = open(port);
    await waitFor(() => raw.messages.some((m) => m.type === "sync"), 5000, "sync");
    // A base that is not the server's state: each restore is refused with a sync.
    const refused = JSON.stringify({
      type: "update",
      data: [0, 0],
      base: Array.from(Y.encodeStateVector(new Map([[1, 1]]) as never)),
    });
    // The default window (10 s) closes the socket at the sixth restore.
    for (let i = 0; i < 8; i++) {
      raw.ws.send(refused);
      await sleep(30);
    }
    await waitFor(() => raw.messages.filter((m) => m.type === "sync").length >= 8, 3000, "syncs");
    expect(raw.ws.readyState).toBe(WsWebSocket.OPEN);
  });

  it("YJS_SYNC_BUFFER_BYTES sets how much unsent data a socket may hold", async () => {
    const port = await start({ YJS_SYNC_BUFFER_BYTES: "1024" });
    const reader = open(port);
    const writer = open(port);
    await waitFor(
      () => reader.messages.some((m) => m.type === "sync") && writer.messages.some((m) => m.type === "sync"),
      5000,
      "syncs",
    );
    // The reader stops reading, so what is sent to it queues up.
    (reader.ws as unknown as { _socket: { pause(): void } })._socket.pause();
    const big = "x".repeat(60_000);
    for (let i = 0; i < 20 && reader.ws.readyState === WsWebSocket.OPEN; i++) {
      writer.ws.send(appendUpdate(writer, big));
      await sleep(25);
    }
    // The default limit is 8 MiB, more than these updates add up to (about 4 MB of JSON).
    (reader.ws as unknown as { _socket: { resume(): void } })._socket.resume();
    expect(await Promise.race([reader.closed, sleep(3000).then(() => -1)])).toBe(1013);
  });
});
