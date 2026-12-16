import { describe, it, expect, beforeAll } from "vitest";
import app from "../src/app.js";
import { readProjectFile } from "../src/lib/storage.js";
import { authCookie, createUser } from "./helpers.js";

let userId: string;

beforeAll(async () => {
  userId = await createUser("starter@example.com");
});

async function create(name: string): Promise<string> {
  const res = await app.request("/api/projects", {
    method: "POST",
    headers: { Cookie: await authCookie(userId), "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  const project = (await res.json()) as { id: string };
  return readProjectFile(project.id, "main.typ") ?? "";
}

describe("blank document starter", () => {
  it("starts with the LaTeX article look", async () => {
    const text = await create("My essay");
    expect(text).not.toContain("#import");
    expect(text).toContain('paper: "a4", margin: 1in');
    expect(text).toContain('font: ("New Computer Modern", "Libertinus Serif"), size: 10pt');
    // The same text rule as doc-setup in templates/_shared/lib.typ.
    expect(text).toMatch(
      /^#set text\(font: \("New Computer Modern", "Libertinus Serif"\), size: 10pt, number-type: "lining", fill: black, lang: "en", region: "IN", hyphenate: true, overhang: false\)$/m,
    );
    expect(text).toContain("justify: true");
    expect(text).toContain("first-line-indent: 1.5em");
    expect(text).toContain("#set block(spacing: 1.2em)");
    expect(text).toContain("(14.4pt, 18pt, 15.07pt, 9.9pt)");
    expect(text).toContain("(10pt, 12pt, 13.99pt, 6.46pt)");
    expect(text).toContain("calc.min(it.level, 3)");
    expect(text).toContain("footer-descent: 30pt - 10pt * 0.683");
    expect(text).toContain('text(size: 17.28pt, "My essay")');
    expect(text).toMatch(/^= Introduction$/m);
    expect(text).toContain("Start writing here.");
    expect(text).not.toContain("margin: 2cm");
  });

  it("keeps a hostile name inside an escaped string", async () => {
    const name = '#panic("x") *bold*';
    const text = await create(name);
    const literal = '"#panic(\\"x\\") *bold*"';
    expect(text).toContain(`text(size: 17.28pt, ${literal})`);
    // The name appears nowhere else except the same literal in set document.
    expect(text.split(name).length - 1).toBe(0);
    expect(text.split(literal).length - 1).toBe(2);
    expect(text).not.toMatch(/^#panic/m);
  });

  it("escapes backslashes, quotes and control characters", async () => {
    const text = await create('a\\b"c`$<@[]_ \u0001');
    expect(text).toContain('"a\\\\b\\"c`$<@[]_ \\u{1}"');
  });
});
