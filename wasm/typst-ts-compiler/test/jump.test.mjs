import { before, test } from "node:test";
import assert from "node:assert/strict";
import {
  loadCompiler, readFixture, mountFixture, compileVector, renderSvg, raw,
} from "./lib/load.mjs";
import { parseRuns, glyphPoint, findWord, apply } from "./lib/svg-runs.mjs";

const files = readFixture("basic");
const MAIN = files.get("main.typ");
const lines = { main: MAIN.split("\n"), lib: files.get("sub/lib.typ").split("\n") };

let driver, c, runs;

const col = (file, line, needle) => {
  const i = lines[file][line].indexOf(needle);
  assert.ok(i >= 0, `"${needle}" not on ${file}:${line}`);
  return i;
};
const offsetOf = (file, line, column) => {
  let n = 0;
  for (let i = 0; i < line; i++) n += lines[file][i].length + 1;
  return n + column;
};
const clickIn = (cc, rs, word, charIdx, frac = 0.25, nth = 0) => {
  const { run, charIndex } = findWord(rs, word, nth);
  const p = glyphPoint(run, charIndex + charIdx, frac);
  return cc.jump_from_click(p.page, p.x, p.y);
};
const clickWord = (word, charIdx, frac = 0.25, nth = 0) => clickIn(c, runs, word, charIdx, frac, nth);

before(async () => {
  driver = await loadCompiler();
  c = raw(driver);
  // first thing: the API must exist (stock compiler fails here)
  c.jump_from_click(0, 0, 0);
  mountFixture(driver, files);
  const { artifact } = await compileVector(driver);
  assert.ok(artifact, "compile failed");
  runs = parseRuns(await renderSvg(artifact));
});

const shifted = () => {
  const f = new Map(files);
  f.set("main.typ", "// shifted\n" + MAIN);
  return f;
};

test("1. bravo char 2 -> main.typ:4 with UTF-16 column", () => {
  const column = col("main", 4, "bravo") + 2;
  assert.equal(column, 12);
  assert.deepEqual(clickWord("bravo", 2), {
    kind: "file", path: "main.typ", package: null,
    offset: offsetOf("main", 4, column), line: 4, column,
  });
});

test("2. displayed value jumps to the expression that shows it", () => {
  const r = clickWord("Delta", 1);
  assert.equal(r.kind, "file");
  assert.equal(r.path, "sub/lib.typ");
  assert.equal(r.line, 0);
  assert.equal(r.column, col("lib", 0, "#name") + 1);
});

test("3. india -> sub/lib.typ", () => {
  const r = clickWord("india", 1);
  assert.equal(r.kind, "file");
  assert.equal(r.path, "sub/lib.typ");
  assert.equal(r.package, null);
  assert.equal(r.line, 0);
  assert.equal(r.column, col("lib", 0, "india") + 1);
});

test("4. dict value jumps to the field access that shows it", () => {
  const r = clickWord("Kilo", 1);
  assert.equal(r.kind, "file");
  assert.equal(r.path, "sub/lib.typ");
  assert.equal(r.line, 1);
  assert.equal(r.column, col("lib", 1, "#c.name") + 1);
});

test("5. Client -> sub/lib.typ:1", () => {
  const r = clickWord("Client", 0);
  assert.equal(r.kind, "file");
  assert.equal(r.path, "sub/lib.typ");
  assert.equal(r.line, 1);
  assert.equal(r.column, col("lib", 1, "Client"));
});

test("6. foxtrot on page 1", () => {
  const { run } = findWord(runs, "foxtrot");
  assert.equal(run.page, 1);
  const r = clickWord("foxtrot", 3);
  assert.equal(r.kind, "file");
  assert.equal(r.path, "main.typ");
  assert.equal(r.line, 12);
  assert.equal(r.column, col("main", 12, "foxtrot") + 3);
});

test("7. click past half the glyph moves one character", () => {
  const r = clickWord("bravo", 2, 0.75);
  assert.equal(r.column, col("main", 4, "bravo") + 3);
});

test("8. margins and invalid input give undefined", () => {
  assert.equal(c.jump_from_click(0, 5, 5), undefined);
  assert.equal(c.jump_from_click(99, 100, 100), undefined);
  assert.equal(c.jump_from_click(0, NaN, NaN), undefined);
  assert.equal(c.jump_from_click(0, -50, -50), undefined);
});

test("9. link gives a url", () => {
  const r = clickWord("hotel", 1);
  assert.equal(r.kind, "url");
  assert.ok(r.url.startsWith("https://example.com"), r.url);
});

test("10. jump_from_cursor finds the text position", () => {
  const off = offsetOf("main", 4, col("main", 4, "bravo") + 1);
  const res = c.jump_from_cursor("main.typ", off);
  assert.ok(Array.isArray(res));
  const { run, charIndex } = findWord(runs, "bravo");
  const { x: X, y: Y } = apply(run.toPage, run.glyphX[charIndex], 0);
  assert.ok(
    res.some((p) => p.page === 0 && Math.abs(p.y - Y) < 1 && run.baseline.x - 0.5 <= p.x && p.x <= X + 0.5),
    `no match for (${X}, ${Y}) in ${JSON.stringify(res)}`,
  );
  assert.deepEqual(c.jump_from_cursor("/main.typ", off), res);
});

test("11. jump_from_cursor on unknown file or non-text", () => {
  assert.deepEqual(c.jump_from_cursor("nope.typ", 0), []);
  assert.deepEqual(c.jump_from_cursor("main.typ", 1), []);
});

test("12. fresh compiler has no state", async () => {
  const d = await loadCompiler();
  const cc = raw(d);
  assert.equal(cc.jump_from_click(0, 50, 50), undefined);
  assert.deepEqual(cc.jump_from_cursor("main.typ", 0), []);
});

test("13. failed compile keeps the last document", async () => {
  const d = await loadCompiler();
  const cc = raw(d);
  mountFixture(d, files);
  const { artifact } = await compileVector(d);
  assert.ok(artifact);
  const rs = parseRuns(await renderSvg(artifact));
  assert.equal(clickIn(cc, rs, "bravo", 2).line, 4);
  d.addSource("/main.typ", MAIN + "#let broken = (\n");
  const bad = await compileVector(d);
  assert.equal(bad.artifact, null);
  assert.equal(clickIn(cc, rs, "bravo", 2).line, 4);
});

test("14. recompile after an edit", async () => {
  const d = await loadCompiler();
  const cc = raw(d);
  mountFixture(d, shifted());
  const { artifact } = await compileVector(d);
  assert.ok(artifact);
  const rs = parseRuns(await renderSvg(artifact));
  assert.equal(clickIn(cc, rs, "bravo", 2).line, 5);
});

test("15. incremental compile path", async () => {
  const d = await loadCompiler();
  const cc = raw(d);
  mountFixture(d, files);
  await d.withIncrementalServer(async (srv) => {
    await d.compile({ mainFilePath: "/main.typ", root: "/", incrementalServer: srv, diagnostics: "full" });
  });
  assert.equal(clickWordOn(cc, "bravo", 2).line, 4);
});

function clickWordOn(cc, word, charIdx) {
  return clickIn(cc, runs, word, charIdx);
}

test("16. PDF compile path", async () => {
  // measure on a vector compile of the shifted document
  const m = await loadCompiler();
  mountFixture(m, shifted());
  const { artifact } = await compileVector(m);
  assert.ok(artifact);
  const rs = parseRuns(await renderSvg(artifact));
  const { run, charIndex } = findWord(rs, "bravo");
  const p = glyphPoint(run, charIndex + 2, 0.25);
  // now compile the same document as PDF on a separate driver
  const d = await loadCompiler();
  const cc = raw(d);
  mountFixture(d, shifted());
  const out = await d.compile({ mainFilePath: "/main.typ", root: "/", format: 1, diagnostics: "full" });
  assert.ok(out.result, "pdf compile failed");
  assert.equal(cc.jump_from_click(p.page, p.x, p.y).line, 5);
});

test("17. direct string literal jumps to its opening quote", () => {
  const r = clickWord("November", 2);
  assert.equal(r.kind, "file");
  assert.equal(r.path, "main.typ");
  assert.equal(r.line, 12);
  assert.equal(r.column, col("main", 12, '"'));
});

// ---- boundary / validation / consistency ----

const filesOf = (name) => {
  const m = readFixture(name);
  return new Map([...m].map(([k, v]) => [k, v.split("\n")]));
};
const offsetIn = (ls, line, column) => {
  let n = 0;
  for (let i = 0; i < line; i++) n += ls[i].length + 1;
  return n + column;
};
async function boundaryDriver(name = "boundary") {
  const d = await loadCompiler();
  const cc = raw(d);
  mountFixture(d, readFixture(name));
  const { artifact } = await compileVector(d);
  assert.ok(artifact, `compile of ${name} failed`);
  const svg = await renderSvg(artifact);
  return { cc, rs: parseRuns(svg), pageCount: svg.split('class="typst-page"').length - 1 };
}

test("18. mid-character offsets are floored to the character", async () => {
  const { cc, rs } = await boundaryDriver();
  const ls = filesOf("boundary").get("main.typ");
  const { run } = findWord(rs, "IXYZ");
  const p = glyphPoint(run, 1, 0.25);
  const r = cc.jump_from_click(p.page, p.x, p.y);
  const column = ls[2].indexOf("ı");
  assert.ok(r, "no result");
  assert.equal(r.kind, "file");
  assert.equal(r.path, "main.typ");
  assert.equal(r.line, 2);
  assert.equal(r.column, column);
  assert.equal(r.offset, offsetIn(ls, 2, column));
});

test("19. non-integer or negative page and offset are rejected", () => {
  const { run, charIndex } = findWord(runs, "bravo");
  const p = glyphPoint(run, charIndex + 2, 0.25);
  assert.equal(c.jump_from_click(NaN, p.x, p.y), undefined);
  assert.equal(c.jump_from_click(0.5, p.x, p.y), undefined);
  assert.equal(c.jump_from_click(-1, p.x, p.y), undefined);
  assert.deepEqual(c.jump_from_cursor("main.typ", -1), []);
  assert.deepEqual(c.jump_from_cursor("main.typ", NaN), []);
  assert.deepEqual(c.jump_from_cursor("main.typ", 1.5), []);
});

test("20. a link to a page that does not exist gives undefined", async () => {
  const { cc, rs } = await boundaryDriver();
  const { run, charIndex } = findWord(rs, "yankee");
  const p = glyphPoint(run, charIndex + 1, 0.25);
  assert.equal(cc.jump_from_click(p.page, p.x, p.y), undefined);
});

for (const name of ["basic", "boundary"]) {
  test(`21. every click result is internally consistent (${name})`, async () => {
    const { cc, pageCount } = await boundaryDriver(name);
    const fl = filesOf(name);
    const counts = { file: 0, position: 0, url: 0 };
    for (let pg = 0; pg < pageCount; pg++) {
      for (let x = 0; x < 300; x += 2) {
        for (let y = 0; y < 200; y += 2) {
          const r = cc.jump_from_click(pg, x, y);
          if (!r) continue;
          const bad = (why) =>
            assert.fail(`${name} page ${pg} x ${x} y ${y}: ${why}: ${JSON.stringify(r)}`);
          counts[r.kind] = (counts[r.kind] ?? 0) + 1;
          if (r.kind === "file") {
            const ls = fl.get(r.path);
            if (!ls) bad("unknown path");
            if (r.package !== null) bad("package not null");
            for (const k of ["offset", "line", "column"]) if (!Number.isInteger(r[k])) bad(`${k} not integer`);
            if (!(r.line >= 0 && r.line < ls.length)) bad("line out of range");
            if (!(r.column >= 0 && r.column <= ls[r.line].length)) bad("column out of range");
            if (r.offset !== offsetIn(ls, r.line, r.column)) bad("offset inconsistent");
          } else if (r.kind === "position") {
            if (!(r.page >= 0 && r.page < pageCount)) bad("page out of range");
          } else if (r.kind === "url") {
            if (typeof r.url !== "string") bad("url not string");
          }
        }
      }
    }
    assert.ok(counts.file >= 50, `${name}: only ${counts.file} file results`);
    for (const [path, text] of readFixture(name)) {
      if (path !== "main.typ") continue;
      for (let o = 0; o <= text.length; o++) {
        const res = cc.jump_from_cursor("main.typ", o);
        assert.ok(Array.isArray(res), `${name} offset ${o}: not an array`);
        for (const q of res) {
          const ok = Number.isInteger(q.page) && q.page >= 0 && q.page < pageCount &&
            Number.isFinite(q.x) && q.x >= 0 && q.x <= 300 && Number.isFinite(q.y) && q.y >= 0 && q.y <= 200;
          assert.ok(ok, `${name} cursor offset ${o}: ${JSON.stringify(q)}`);
        }
      }
    }
  });
}

test("22. clear_jump forgets the document", async () => {
  const d = await loadCompiler();
  const cc = raw(d);
  mountFixture(d, files);
  const { artifact } = await compileVector(d);
  assert.ok(artifact);
  const rs = parseRuns(await renderSvg(artifact));
  assert.equal(clickIn(cc, rs, "bravo", 2).line, 4);
  cc.clear_jump();
  assert.equal(clickIn(cc, rs, "bravo", 2), undefined);
  assert.deepEqual(cc.jump_from_cursor("main.typ", 0), []);
  const again = await compileVector(d);
  assert.ok(again.artifact);
  assert.equal(clickIn(cc, rs, "bravo", 2).line, 4);
});
