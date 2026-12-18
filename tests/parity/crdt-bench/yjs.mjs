// Yjs runner for the CRDT bench (contract: .swarm/specs/CB-shared.md).
// node --expose-gc yjs.mjs typing|load|attack|hold <path> [runs]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";

const [mode, target, extra] = process.argv.slice(2);

function readFrames(path) {
  const b = readFileSync(path);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = dv.getUint32(0, true);
  const out = [];
  let at = 4;
  for (let i = 0; i < n; i++) {
    const len = dv.getUint32(at, true);
    out.push(new Uint8Array(b.buffer, b.byteOffset + at + 4, len));
    at += 4 + len;
  }
  return out;
}

function fnv(doc) {
  const bytes = new TextEncoder().encode(doc.getText("content").toString());
  let h = 0xcbf29ce484222325n;
  for (const x of bytes) h = BigInt.asUintN(64, (h ^ BigInt(x)) * 0x100000001b3n);
  return h.toString(16).padStart(16, "0");
}

const out = (o) => process.stdout.write(JSON.stringify({ runtime: "yjs", ...o }) + "\n");
const bin = (p) => new Uint8Array(readFileSync(p));
const timed = (fn) => {
  const t = performance.now();
  fn();
  return performance.now() - t;
};

if (mode === "typing") {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, bin(join(target, "base.bin")));
  const ups = readFrames(join(target, "typing.bin"));
  const per = ups.map((u) => timed(() => Y.applyUpdate(doc, u)));
  out({ mode, n: ups.length, per_update_ms: per, text_hash: fnv(doc) });
} else if (mode === "load") {
  const base = bin(join(target, "base.bin"));
  const runs = Number(extra ?? 7);
  const r = { load_ms: [], sv_ms: [], full_ms: [] };
  let sv_bytes = 0, full_bytes = 0, hash = "";
  const empty = Y.encodeStateVector(new Y.Doc());
  for (let i = 0; i < runs; i++) {
    const doc = new Y.Doc();
    r.load_ms.push(timed(() => Y.applyUpdate(doc, base)));
    let sv, full;
    r.sv_ms.push(timed(() => { sv = Y.encodeStateVector(doc); }));
    r.full_ms.push(timed(() => { full = Y.encodeStateAsUpdate(doc, empty); }));
    sv_bytes = sv.length;
    full_bytes = full.length;
    hash = fnv(doc);
  }
  out({ mode, ...r, sv_bytes, full_bytes, text_hash: hash });
} else if (mode === "attack") {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, bin(join(target, "base.bin")));
  const prelude = readFrames(join(target, "prelude.bin"));
  const ups = readFrames(join(target, "updates.bin"));
  const prelude_ms = prelude.map((u) => timed(() => Y.applyUpdate(doc, u)));
  const apply_ms = ups.map((u) => timed(() => Y.applyUpdate(doc, u)));
  out({
    mode,
    slug: target.split("/").filter(Boolean).pop(),
    frame_bytes: ups.map((u) => u.length),
    apply_ms,
    prelude_ms,
    text_hash: fnv(doc),
  });
} else if (mode === "hold") {
  let doc = null;
  if (target !== "none") {
    doc = new Y.Doc();
    Y.applyUpdate(doc, bin(join(target, "base.bin")));
  }
  global.gc();
  global.gc();
  out({ mode, ready: true, heap_bytes: process.memoryUsage().heapUsed });
  globalThis.__keep = doc;
  setInterval(() => {}, 1 << 30);
} else {
  console.error("usage: yjs.mjs typing|load|attack|hold <path> [runs]");
  process.exit(2);
}
