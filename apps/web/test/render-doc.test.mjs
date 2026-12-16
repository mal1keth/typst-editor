import { test } from "node:test";
import assert from "node:assert/strict";
import { openRenderDoc } from "../src/lib/render-doc.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeRenderer() {
  const r = {
    sessions: 0,
    ended: [],
    async runWithSession(_opts, fn) {
      const n = ++r.sessions;
      await fn({ retrievePagesInfo: () => [{ pageOffset: 0, width: 100, height: 100 }] });
      r.ended.push(n);
    },
  };
  return r;
}

function tracker() {
  const log = [];
  let active = 0;
  let overlap = false;
  const fn = async () => {
    if (++active > 1) overlap = true;
    log.push("enter");
    await sleep(30);
    log.push("exit");
    active--;
  };
  return { fn, log, get overlap() { return overlap; } };
}

test("back-to-back uses never overlap", async () => {
  const doc = await openRenderDoc(fakeRenderer(), new Uint8Array());
  const t = tracker();
  const res = await Promise.all([doc.use(t.fn), doc.use(t.fn)]);
  assert.deepEqual(res, [true, true]);
  assert.equal(t.overlap, false);
  assert.deepEqual(t.log, ["enter", "exit", "enter", "exit"]);
  doc.close();
});

test("use after close resolves false without calling fn", async () => {
  const doc = await openRenderDoc(fakeRenderer(), new Uint8Array());
  doc.close();
  let called = false;
  assert.equal(await doc.use(async () => { called = true; }), false);
  assert.equal(called, false);
});

test("close during a use releases only after it ends", async () => {
  const r = fakeRenderer();
  const doc = await openRenderDoc(r, new Uint8Array());
  let finished = false;
  const p = doc.use(async () => {
    await sleep(40);
    finished = true;
  });
  await sleep(5);
  doc.close();
  await sleep(10);
  assert.deepEqual(r.ended, []);
  assert.equal(await p, true);
  assert.equal(finished, true);
  await sleep(10);
  assert.deepEqual(r.ended, [1]);
});

test("two docs on one renderer never overlap", async () => {
  const r = fakeRenderer();
  const a = await openRenderDoc(r, new Uint8Array());
  const b = await openRenderDoc(r, new Uint8Array());
  const t = tracker();
  await Promise.all([a.use(t.fn), b.use(t.fn)]);
  assert.equal(t.overlap, false);
  a.close();
  b.close();
});
