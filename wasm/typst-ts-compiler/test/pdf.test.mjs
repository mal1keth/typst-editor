import { before, test } from "node:test";
import assert from "node:assert/strict";
import { loadCompiler, raw } from "./lib/load.mjs";

const TEXT = `#set document(title: [Title])
#set page(width: 8cm, height: 4cm)
#set text(font: "Noto Sans")
= One
#pagebreak()
Two
#pagebreak()
Three`;
const NO_ALT = `${TEXT}
#image(bytes("<svg xmlns='http://www.w3.org/2000/svg' width='9' height='9'/>"), format: "svg")`;

let driver;
before(async () => {
  driver = await loadCompiler();
});

/** What get_pdf gives for a text; a PDF as Latin-1. */
function pdf(text, pages = [], standard = undefined, tagged = true) {
  driver.addSource("/main.typ", text);
  const world = raw(driver).snapshot("/", "/main.typ");
  try {
    const { result, ...rest } = world.get_pdf(new Uint32Array(pages), standard, tagged);
    return { count: world.page_count(), pdf: result && Buffer.from(result).toString("latin1"), ...rest };
  } finally {
    world.free();
  }
}

test("the whole document, with tags unless they are switched off", () => {
  const whole = pdf(TEXT);
  assert.equal(whole.count, 3);
  assert.match(whole.pdf, /^%PDF-1\.7/);
  assert.match(whole.pdf, /\/Count 3\b/);
  assert.match(whole.pdf, /\/StructTreeRoot/);
  const untagged = pdf(TEXT, [], undefined, false).pdf;
  assert.match(untagged, /\/Count 3\b/);
  assert.doesNotMatch(untagged, /\/StructTreeRoot/);
});

test("some pages", () => {
  const some = pdf(TEXT, [1, 3]).pdf;
  assert.match(some, /\/Count 2\b/);
  assert.doesNotMatch(some, /\/Count 3\b|\/StructTreeRoot/);
});

test("each standard leaves its mark", () => {
  for (const version of ["1.4", "1.5", "1.6", "1.7", "2.0"]) {
    assert.ok(pdf(TEXT, [], version).pdf.startsWith(`%PDF-${version}`), version);
  }
  for (const name of ["a-1b", "a-1a", "a-2b", "a-2u", "a-2a", "a-3b", "a-3u", "a-3a", "a-4", "a-4f", "a-4e"]) {
    const made = pdf(TEXT, [], name).pdf;
    assert.equal(/pdfaid:part>(\d)/.exec(made)?.[1], name[2], name);
    assert.equal(/pdfaid:conformance>(\w)/.exec(made)?.[1], name[3]?.toUpperCase(), name);
  }
  assert.match(pdf(TEXT, [], "ua-1").pdf, /pdfuaid:part>1/);
  assert.throws(() => pdf(TEXT, [], "a-9"));
});

test("a document that breaks the standard, and one that doesn't compile, say where and why", () => {
  assert.ok(pdf(NO_ALT).pdf);
  const broken = pdf(NO_ALT, [], "ua-1");
  assert.equal(broken.pdf, undefined);
  assert.equal(broken.hasError, true);
  assert.equal(broken.diagnostics[0].path, "/main.typ");
  assert.match(broken.diagnostics[0].range, /^8:/);
  assert.match(broken.diagnostics[0].message, /^PDF\/UA-1 error: missing alt text, hints: make sure/);

  const wrong = pdf("#nothing");
  assert.equal(wrong.count, 0);
  assert.equal(wrong.hasError, true);
  assert.match(wrong.diagnostics[0].message, /unknown variable/);
});
