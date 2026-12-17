import { describe, expect, it } from "vitest";
import {
  collectComments,
  collectErrors,
  leaves,
  parseTypst,
  pathTo,
  type TNode,
} from "./typstSyntax";

function find(n: TNode, kind: string): TNode[] {
  return [n, ...n.children.flatMap((c) => find(c, kind))].filter((x) => x.kind === kind);
}

describe("typstSyntax", () => {
  it("finds Strong at 2..6 in `x *ab* y`", () => {
    const strong = find(parseTypst("x *ab* y"), "Strong");
    expect(strong.map((s) => [s.from, s.to])).toEqual([[2, 6]]);
  });

  it("reports unclosed delimiter for `foo_*bar*`", () => {
    const errs = collectErrors(parseTypst("foo_*bar*"));
    expect(errs.some((e) => e.message.includes("unclosed delimiter"))).toBe(true);
  });

  it("finds a BlockComment in `and/*or*`", () => {
    const c = collectComments(parseTypst("and/*or*"));
    expect(c).toEqual([{ from: 3, to: 8 }]);
  });

  it("parses FieldAccess over FuncCall in `#underline[c].yaml`", () => {
    const fa = find(parseTypst("#underline[c].yaml"), "FieldAccess");
    expect(fa.length).toBe(1);
    expect(fa[0].children.some((c) => c.kind === "FuncCall")).toBe(true);
  });

  it("gives FuncCall followed by Semicolon for `#strong[x];y`", () => {
    const root = parseTypst("#strong[x];y");
    const call = find(root, "FuncCall")[0];
    const semi = find(root, "Semicolon")[0];
    expect(call.to).toBe(semi.from);
  });

  it("has correct UTF-16 offsets in `कि *ताब*`", () => {
    const text = "कि *ताब*";
    const strong = find(parseTypst(text), "Strong")[0];
    expect(text.slice(strong.from, strong.to)).toBe("*ताब*");
    expect(strong.from).toBe(text.indexOf("*"));
  });

  it("leaves and pathTo work", () => {
    const root = parseTypst("x *ab* y");
    const ls = leaves(root);
    expect(ls.map((l) => l.to).at(-1)).toBe(8);
    expect(ls.find((l) => l.kind === "Text" && l.from === 3)?.path).toBe("Strong/Markup");
    const p = pathTo(root, 3, 4);
    expect(p[0]).toBe(root);
    expect(p.map((n) => n.kind)).toContain("Strong");
  });
});
