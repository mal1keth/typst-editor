import { test } from "node:test";
import assert from "node:assert/strict";
import { openLiveDoc, runOnRenderer } from "../src/lib/render-doc.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeRenderer() {
  const r = {
    sessions: 0,
    ended: [],
    manipulated: [],
    async runWithSession(fn) {
      const n = ++r.sessions;
      await fn({ retrievePagesInfo: () => [{ pageOffset: 0, width: 100, height: 100 }] });
      r.ended.push(n);
    },
    manipulateData(opts) {
      r.manipulated.push(opts);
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

const payload = (prefix = "new") => new TextEncoder().encode(prefix + ",data");

test("back-to-back snapshot uses never overlap", async () => {
  const live = await openLiveDoc(fakeRenderer(), 1);
  await live.apply("reset", payload());
  const snap = live.snapshot(1);
  const t = tracker();
  const res = await Promise.all([snap.use(t.fn), snap.use(t.fn)]);
  assert.deepEqual(res, [true, true]);
  assert.equal(t.overlap, false);
  assert.deepEqual(t.log, ["enter", "exit", "enter", "exit"]);
  live.close();
});

test("apply waits for an in-flight use and vice versa", async () => {
  const r = fakeRenderer();
  const live = await openLiveDoc(r, 1);
  await live.apply("reset", payload());
  const snap = live.snapshot(1);
  const order = [];
  const use = snap.use(async () => {
    order.push("use-start");
    await sleep(30);
    order.push("use-end");
  });
  await sleep(5);
  const apply = live.apply("merge", payload("diff-v1")).then(() => order.push("apply"));
  await Promise.all([use, apply]);
  assert.deepEqual(order, ["use-start", "use-end", "apply"]);

  // A use queued behind an apply waits for it (and resolves false: the version moved on).
  const snap2 = live.snapshot(2);
  const order2 = [];
  const apply2 = live.apply("merge", payload("diff-v1")).then(() => order2.push("apply"));
  const use2 = snap2.use(async () => { order2.push("use"); });
  assert.equal(await use2, false);
  await apply2;
  assert.deepEqual(order2, ["apply"]);
  live.close();
});

test("two LiveDocs on one renderer never overlap", async () => {
  const r = fakeRenderer();
  const a = await openLiveDoc(r, 1);
  const b = await openLiveDoc(r, 2);
  await a.apply("reset", payload());
  await b.apply("reset", payload());
  const t = tracker();
  await Promise.all([a.snapshot(1).use(t.fn), b.snapshot(2).use(t.fn)]);
  assert.equal(t.overlap, false);
  a.close();
  b.close();
});

test("use after close resolves false without calling fn", async () => {
  const live = await openLiveDoc(fakeRenderer(), 1);
  await live.apply("reset", payload());
  const snap = live.snapshot(1);
  live.close();
  let called = false;
  assert.equal(await snap.use(async () => { called = true; }), false);
  assert.equal(called, false);
});

test("a snapshot's use after a later apply resolves false", async () => {
  const live = await openLiveDoc(fakeRenderer(), 1);
  await live.apply("reset", payload());
  const snap = live.snapshot(1);
  await live.apply("merge", payload("diff-v1"));
  let called = false;
  assert.equal(await snap.use(async () => { called = true; }), false);
  assert.equal(called, false);
  live.close();
});

test("a bad payload prefix rejects and sets broken", async () => {
  const r = fakeRenderer();
  const live = await openLiveDoc(r, 1);
  await assert.rejects(live.apply("merge", new TextEncoder().encode("bogus,data")));
  assert.equal(live.broken, true);
  assert.equal(r.manipulated.length, 0);
  live.close();
});

test("close frees the session before the next chained task starts", async () => {
  const log = [];
  // Same shape as typst.ts: await fn(session), then session.free().
  const r = {
    async runWithSession(fn) {
      const session = { retrievePagesInfo: () => [] };
      try {
        const res = await fn(session);
        await sleep(10);
        log.push("free");
        return res;
      } catch (e) {
        log.push("free");
        throw e;
      }
    },
    manipulateData() {},
  };
  const live = await openLiveDoc(r, 1);
  live.close();
  await runOnRenderer(r, () => { log.push("next"); });
  assert.deepEqual(log, ["free", "next"]);
});

function probeRenderer() {
  const r = {
    state: "empty",
    failMergeNow: false,
    failPagesNow: false,
    async runWithSession(fn) {
      await fn({
        retrievePagesInfo: () => {
          if (r.failPagesNow) throw new Error("pages boom");
          return [{ pageOffset: 0, width: 100, height: 100 }];
        },
      });
    },
    manipulateData({ action, data }) {
      const text = new TextDecoder().decode(data);
      if (action === "merge" && r.failMergeNow) {
        r.state = "torn:" + text;
        throw new Error("merge boom");
      }
      r.state = text;
    },
  };
  return r;
}

test("a failed merge breaks the LiveDoc and the old snapshot no longer draws", async () => {
  const r = probeRenderer();
  const live = await openLiveDoc(r, 1);
  await live.apply("reset", payload("new"));
  const snap = live.snapshot(1);
  r.failMergeNow = true;
  await assert.rejects(live.apply("merge", payload("diff-v1")));
  assert.equal(live.broken, true);
  let called = false;
  assert.equal(await snap.use(async () => { called = true; }), false);
  assert.equal(called, false);
  live.close();
});

test("retrievePagesInfo throwing after a merge breaks the LiveDoc and use resolves false", async () => {
  const r = probeRenderer();
  const live = await openLiveDoc(r, 1);
  await live.apply("reset", payload("new"));
  const snap = live.snapshot(1);
  r.failPagesNow = true;
  await assert.rejects(live.apply("merge", payload("diff-v1")));
  assert.equal(live.broken, true);
  let called = false;
  assert.equal(await snap.use(async () => { called = true; }), false);
  assert.equal(called, false);
  live.close();
});
