// Drift scenario: many edits in many places, with checks spread through the session.
import { join } from "node:path";
import { hashString, rng } from "./util.mjs";
import { state, waitForTp, waitQuiet, setPreviewScroll, placeCaret } from "./page-tools.mjs";

const KINDS = [
  "type-start", "burst-mid", "type-end", "para-mid", "backspace-start",
  "delete-line-mid", "burst-start", "undo", "type-end2", "two-places",
];
const FORBIDDEN = "#$[]{}<>@=*_`/\\|~";

/** A plain prose line: text can be appended to it without breaking the markup. */
export function isProseLine(text) {
  const t = String(text ?? "").trim();
  if (t.length < 40) return false;
  if (!/^[A-Za-z]/.test(t)) return false;
  for (const ch of t) if (FORBIDDEN.includes(ch)) return false;
  return /[A-Za-z.,]$/.test(t);
}

/** n ops, kind by k % 10, one rng draw per op. */
export function planDriftOps(n, seed) {
  const r = rng(seed);
  const ops = [];
  for (let k = 0; k < n; k++) ops.push({ k, kind: KINDS[k % 10], frac: r() });
  return ops;
}

// ---- in-page helpers (self-contained: Playwright serialises them) ----
function docInfo() {
  const el = document.querySelector(".cm-content");
  const tile = el && (el.cmView || el.cmTile);
  const view = tile && (tile.view || (tile.root && tile.root.view));
  if (!view) return null;
  return { lines: view.state.doc.lines };
}

function resolveMiddle({ lo, hi, frac }) {
  const el = document.querySelector(".cm-content");
  const tile = el && (el.cmView || el.cmTile);
  const view = tile && (tile.view || (tile.root && tile.root.view));
  if (!view) return null;
  const doc = view.state.doc;
  const prose = (text) => {
    const t = String(text).trim();
    if (t.length < 40 || !/^[A-Za-z]/.test(t)) return false;
    for (const ch of t) if ("#$[]{}<>@=*_`/\\|~".includes(ch)) return false;
    return /[A-Za-z.,]$/.test(t);
  };
  const h = Math.min(hi, doc.lines);
  const l = Math.max(1, lo);
  if (h < l) return null;
  const start = l + Math.floor(frac * (h - l));
  for (let n = start; n <= h; n++) if (prose(doc.line(n).text)) return n;
  for (let n = start - 1; n >= l; n--) if (prose(doc.line(n).text)) return n;
  return null;
}

function proseBounds() {
  const el = document.querySelector(".cm-content");
  const tile = el && (el.cmView || el.cmTile);
  const view = tile && (tile.view || (tile.root && tile.root.view));
  if (!view) return null;
  const doc = view.state.doc;
  const prose = (text) => {
    const t = String(text).trim();
    if (t.length < 40 || !/^[A-Za-z]/.test(t)) return false;
    for (const ch of t) if ("#$[]{}<>@=*_`/\\|~".includes(ch)) return false;
    return /[A-Za-z.,]$/.test(t);
  };
  let first = null, last = null;
  for (let n = 1; n <= doc.lines; n++) if (prose(doc.line(n).text)) { first = n; break; }
  for (let n = doc.lines; n >= 1; n--) if (prose(doc.line(n).text)) { last = n; break; }
  return { first, last, lines: doc.lines };
}

function selectLine(n) {
  const el = document.querySelector(".cm-content");
  const tile = el && (el.cmView || el.cmTile);
  const view = tile && (tile.view || (tile.root && tile.root.view));
  if (!view) return { ok: false };
  const line = view.state.doc.line(Math.max(1, Math.min(n, view.state.doc.lines)));
  view.dispatch({ selection: { anchor: line.from, head: line.to } });
  view.focus();
  return { ok: true, focused: document.activeElement === el };
}

async function openFileViaTree(page, path) {
  const name = path.split("/").pop();
  const s0 = await state(page);
  const btn = page.locator("button", { has: page.locator(`span.truncate:text-is("${name.replace(/"/g, '\\"')}")`) }).first();
  await btn.click({ timeout: 15_000 });
  try {
    await waitForTp(page, s0.logLength, [{ name: "tp:open-file", detail: { path } }], 30_000);
  } catch { /* fall through to the quiet wait */ }
  await waitQuiet(page, { quietMs: 2000, maxMs: 120_000 });
}

export async function scenarioDrift({ page, fixture, server, projectId, outDir, runId, edits = 50, every = 10 }) {
  const manifest = fixture.manifest || {};
  const pages = manifest.actualPages ?? manifest.targetPages;
  if (pages > 500) return { ok: true, skipped: "over 500 pages" };

  const { settle, compareWithReference, cliPageCount } = await import("./checks.mjs");

  const mainFile = manifest.mainFile || "main.typ";
  const edit = manifest.edit || {};
  const editFile = edit.file || mainFile;
  const out = {
    ok: false, edits, every, checkpoints: [],
    waits: { updated: 0, timedOut: 0, compileErrors: 0 },
    cli: null, notes: [], opsRun: 0, files: [],
  };
  const useFile = (f) => { if (out.files[out.files.length - 1] !== f) out.files.push(f); };

  const info0 = await page.evaluate(docInfo);
  if (!info0) throw new Error("drift: EditorView not found on .cm-content");

  let currentFile = mainFile;
  let startLine = edit.startLine;
  let endOffset = 0;
  const setBoundsFromManifest = async () => {
    const d = await page.evaluate(docInfo);
    startLine = edit.startLine;
    endOffset = d.lines - edit.endLine;
  };
  const setBoundsFromProse = async () => {
    const b = await page.evaluate(proseBounds);
    if (!b || b.first == null) throw new Error("no prose lines in file");
    startLine = b.first;
    endOffset = b.lines - b.last;
  };
  const savedBounds = new Map();
  const switchTo = async (file, prose) => {
    if (file !== currentFile) {
      savedBounds.set(currentFile, { startLine, endOffset });
      await openFileViaTree(page, file);
    }
    currentFile = file;
    useFile(file);
    const saved = savedBounds.get(file);
    if (saved) ({ startLine, endOffset } = saved);
    else if (prose) await setBoundsFromProse();
    else await setBoundsFromManifest();
  };

  // Initial file.
  try {
    if (editFile !== mainFile) await openFileViaTree(page, editFile);
    currentFile = editFile;
    useFile(editFile);
    await waitQuiet(page, { quietMs: 2000, maxMs: 120_000 });
    await setBoundsFromManifest();
  } catch (e) {
    out.notes.push(`open edit file: ${e.message}`);
  }

  let chapterFile = null;
  if (manifest.kind === "include") {
    const chapters = (manifest.files || []).map((f) => f.path).filter((p) => /^chapters\/.*\.typ$/.test(p)).sort();
    chapterFile = chapters[chapters.length - 1] || null;
  }

  let typedAny = false;
  const checkpoint = async (afterEdits) => {
    const t0 = Date.now();
    try {
      await settle(page, { needSave: typedAny });
      const cmp = await compareWithReference(page, {
        source: { projectId }, mainFile, pages: [0, -1], outDir, label: `${runId}-drift-${afterEdits}`,
      });
      out.checkpoints.push({
        afterEdits,
        ok: !!(cmp.ok && cmp.preview.pageCount === cmp.reference.pageCount),
        previewPageCount: cmp.preview.pageCount,
        referencePageCount: cmp.reference.pageCount,
        indicatorText: cmp.preview.indicatorText,
        pages: cmp.pages.map((p) => ({ index: p.index, status: p.status, diffPixels: p.diffPixels })),
        referenceError: cmp.reference.error ?? null,
        ms: Date.now() - t0,
      });
    } catch (e) {
      out.notes.push(`checkpoint ${afterEdits}: ${e.message}`);
      out.checkpoints.push({
        afterEdits, ok: false, previewPageCount: null, referencePageCount: null, indicatorText: null,
        pages: [], referenceError: e.message, ms: Date.now() - t0,
      });
    }
    await setPreviewScroll(page, 0);
    await waitQuiet(page, { quietMs: 1000, maxMs: 30_000 });
  };

  const caretAt = async (line) => {
    const c = await placeCaret(page, line);
    if (!c.ok) throw new Error(`caret: ${c.reason}`);
    if (!c.focused) await page.locator(".cm-content").focus();
    return c;
  };
  const endLineNow = async () => (await page.evaluate(docInfo)).lines - endOffset;
  const middleNow = async (frac) => {
    const d = await page.evaluate(docInfo);
    const n = await page.evaluate(resolveMiddle, { lo: startLine + 1, hi: d.lines - endOffset - 1, frac });
    return n ?? startLine;
  };

  const runOp = async (op) => {
    const { k, kind, frac } = op;
    const waits = ["type-start", "type-end", "backspace-start", "type-end2", "two-places"].includes(kind);
    const s0 = waits ? await state(page) : null;
    switch (kind) {
      case "type-start":
        await caretAt(startLine); await page.keyboard.press("a"); break;
      case "burst-mid":
        await caretAt(await middleNow(frac)); await page.keyboard.type(" drift", { delay: 40 }); break;
      case "type-end":
        await caretAt(await endLineNow()); await page.keyboard.press("b"); break;
      case "para-mid":
        await caretAt(await middleNow(frac));
        await page.keyboard.press("Enter");
        await page.keyboard.type(`Drift paragraph ${k}.`, { delay: 20 });
        break;
      case "backspace-start":
        await caretAt(startLine); await page.keyboard.press("Backspace"); break;
      case "delete-line-mid": {
        const sel = await page.evaluate(selectLine, await middleNow(frac));
        if (!sel.ok) throw new Error("select line failed");
        if (!sel.focused) await page.locator(".cm-content").focus();
        await page.keyboard.press("Backspace");
        break;
      }
      case "burst-start":
        await caretAt(startLine); await page.keyboard.type("lorem ipsum ", { delay: 30 }); break;
      case "undo":
        await page.keyboard.press("ControlOrMeta+z"); break;
      case "type-end2":
        await caretAt(await endLineNow()); await page.keyboard.press("c"); break;
      case "two-places":
        await caretAt(await middleNow(frac)); await page.keyboard.press("x");
        await caretAt(startLine); await page.keyboard.press("y");
        break;
      default:
        throw new Error(`unknown kind ${kind}`);
    }
    typedAny = true;
    if (waits) {
      try {
        const hit = await waitForTp(page, s0.logLength, [
          { name: "tp:page-attached", detail: { page: s0.activePage }, artifactIdGt: s0.artifactId ?? 0 },
          { name: "tp:compile-error" },
        ], 120_000);
        if (hit && hit.name === "tp:compile-error") {
          out.waits.compileErrors++;
          if (out.notes.filter((n) => n.startsWith("compile-error")).length < 5) {
            out.notes.push(`compile-error (op ${k}): ${hit.detail?.message ?? hit.detail?.error ?? JSON.stringify(hit.detail ?? null)}`);
          }
        } else {
          out.waits.updated++;
        }
      } catch {
        out.waits.timedOut++;
      }
    }
  };

  const ops = planDriftOps(edits, hashString(fixture.name + ":drift"));
  await checkpoint(0);
  let lastCheckpointAt = 0;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    try {
      if (chapterFile) {
        if (op.k === 20 && edits > 20) await switchTo(chapterFile, true);
        else if (op.k === 30 && edits > 30) await switchTo(editFile, false);
      }
    } catch (e) {
      out.notes.push(`op ${op.k} switch-file: ${e.message}`);
    }
    try {
      await runOp(op);
    } catch (e) {
      out.notes.push(`op ${op.k} ${op.kind}: ${e.message}`);
    }
    out.opsRun++;
    if ((i + 1) % every === 0) { await checkpoint(i + 1); lastCheckpointAt = i + 1; }
  }
  if (lastCheckpointAt !== ops.length && ops.length > 0) await checkpoint(ops.length);

  const lastCp = out.checkpoints[out.checkpoints.length - 1];
  out.cli = await cliPageCount(join(server.dataDir, "projects", projectId), mainFile);
  out.ok = out.checkpoints.length > 0 && out.checkpoints.every((c) => c.ok) &&
    !!lastCp && out.cli?.pages === lastCp.previewPageCount;
  out.reasons = [];
  for (const c of out.checkpoints) {
    if (c.ok) continue;
    const bad = c.referenceError
      ? `reference: ${c.referenceError}`
      : c.pages.filter((p) => p.status !== "match").map((p) => `p${p.index} ${p.status} (${p.diffPixels} px)`).join(", ");
    out.reasons.push(`checkpoint ${c.afterEdits}: ${bad}` +
      (c.previewPageCount !== c.referencePageCount ? ` pages ${c.previewPageCount} vs ${c.referencePageCount}` : ""));
  }
  if (lastCp && out.cli?.pages !== lastCp.previewPageCount) {
    out.reasons.push(`cli ${out.cli?.pages ?? out.cli?.error} vs preview ${lastCp.previewPageCount}`);
  }
  return out;
}
