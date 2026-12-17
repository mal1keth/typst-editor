import { describe, expect, it, vi } from "vitest";
import { createJumpState, type RawJump } from "./jumpState";

function fakeRaw(click: unknown = { kind: "file", path: "/main.typ", offset: 3 }) {
  return {
    jump_from_click: vi.fn(() => click),
    jump_from_cursor: vi.fn(() => [{ page: 1, x: 2, y: 3 }]),
    clear_jump: vi.fn(),
  } satisfies RawJump;
}

function setup(click?: unknown) {
  const raw = fakeRaw(click);
  const s = createJumpState();
  s.mount(raw);
  s.setSource("main.typ", "hello");
  return { raw, s };
}

describe("jumpState serial", () => {
  it("answers only the current serial", () => {
    const { raw, s } = setup();
    const s1 = s.compileOk();
    s.setSource("main.typ", "hello!");
    const s2 = s.compileOk();
    expect(s2).toBeGreaterThan(s1);
    expect(s.click(raw, 1, s1, 0, 1, 1)).toBeNull();
    expect(s.click(raw, 2, s2, 0, 1, 1)).toEqual({ kind: "file", path: "main.typ", offset: 3, compiledText: "hello!" });
  });

  it("serial 0 or undefined never answers", () => {
    const { raw, s } = setup();
    s.compileOk();
    expect(s.click(raw, 1, 0, 0, 1, 1)).toBeNull();
    expect(s.click(raw, 2, undefined, 0, 1, 1)).toBeNull();
    expect(raw.jump_from_click).not.toHaveBeenCalled();
  });

  it("a PDF compile with equal sources keeps the serial", () => {
    const { raw, s } = setup();
    const s2 = s.compileOk();
    s.pdfOk(raw);
    expect(s.serial).toBe(s2);
    expect(s.click(raw, 1, s2, 0, 1, 1)).not.toBeNull();
    expect(raw.clear_jump).toHaveBeenCalledTimes(1); // only the mount
  });

  it("a PDF compile with different sources clears", () => {
    const { raw, s } = setup();
    const s2 = s.compileOk();
    s.setSource("main.typ", "changed");
    s.pdfOk(raw);
    expect(s.serial).toBe(0);
    expect(raw.clear_jump).toHaveBeenCalledTimes(2);
    expect(s.click(raw, 1, s2, 0, 1, 1)).toBeNull();
    expect(s.cursor(raw, 2, "main.typ", 1, "hello")).toEqual([]);
  });

  it("a throwing compile clears", () => {
    const { raw, s } = setup();
    const s2 = s.compileOk();
    s.compileFailed(raw);
    expect(s.serial).toBe(0);
    expect(raw.clear_jump).toHaveBeenCalledTimes(2);
    expect(s.click(raw, 1, s2, 0, 1, 1)).toBeNull();
  });

  it("mount and reset clear; the counter keeps growing", () => {
    const { raw, s } = setup();
    const s1 = s.compileOk();
    s.mount(raw);
    expect(s.serial).toBe(0);
    expect(s.click(raw, 1, s1, 0, 1, 1)).toBeNull();
    s.setSource("main.typ", "hello");
    const s2 = s.compileOk();
    expect(s2).toBeGreaterThan(s1);
    s.reset(raw);
    expect(s.serial).toBe(0);
    expect(raw.clear_jump).toHaveBeenCalledTimes(3);
  });

  it("a missing raw object never throws", () => {
    const s = createJumpState();
    s.mount(null);
    s.setSource("main.typ", "x");
    const n = s.compileOk();
    expect(s.click(null, 1, n, 0, 0, 0)).toBeNull();
    expect(s.cursor(null, 2, "main.typ", 0, "x")).toEqual([]);
  });
});

describe("jumpState targets", () => {
  it("package targets are null", () => {
    const { raw, s } = setup({ kind: "file", path: "/main.typ", offset: 1, package: "@preview/x:1.0.0" });
    const n = s.compileOk();
    expect(s.click(raw, 1, n, 0, 1, 1)).toBeNull();
  });

  it("file not in compiled is null", () => {
    const { raw, s } = setup({ kind: "file", path: "/other.typ", offset: 1 });
    const n = s.compileOk();
    expect(s.click(raw, 1, n, 0, 1, 1)).toBeNull();
  });

  it("url and position pass through", () => {
    const a = setup({ kind: "url", url: "https://x.org" });
    expect(a.s.click(a.raw, 1, a.s.compileOk(), 0, 0, 0)).toEqual({ kind: "url", url: "https://x.org" });
    const b = setup({ kind: "position", page: 2, x: 1, y: 5 });
    expect(b.s.click(b.raw, 1, b.s.compileOk(), 0, 0, 0)).toEqual({ kind: "position", page: 2, x: 1, y: 5 });
  });

  it("strips a BOM from sources", () => {
    const { raw, s } = setup();
    s.setSource("main.typ", "﻿hello");
    const n = s.compileOk();
    expect(s.click(raw, 1, n, 0, 1, 1)).toMatchObject({ compiledText: "hello" });
  });

  it("a throwing raw call answers null / []", () => {
    const { raw, s } = setup();
    const n = s.compileOk();
    raw.jump_from_click.mockImplementation(() => {
      throw new Error("trap");
    });
    raw.jump_from_cursor.mockImplementation(() => {
      throw new Error("trap");
    });
    expect(s.click(raw, 1, n, 0, 1, 1)).toBeNull();
    expect(s.cursor(raw, 2, "main.typ", 1, "hello")).toEqual([]);
  });

  it("cursor maps the offset and unknown paths answer []", () => {
    const { raw, s } = setup();
    s.compileOk();
    expect(s.cursor(raw, 1, "main.typ", 2, "hello")).toEqual([{ page: 1, x: 2, y: 3 }]);
    expect(raw.jump_from_cursor).toHaveBeenCalledWith("main.typ", 2);
    expect(s.cursor(raw, 2, "nope.typ", 2, "hello")).toEqual([]);
  });
});

describe("jumpState coalescing", () => {
  it("superseded click ids answer without calling raw", () => {
    const { raw, s } = setup();
    const n = s.compileOk();
    s.noteClick(1);
    s.noteClick(2);
    expect(s.click(raw, 1, n, 0, 1, 1)).toBeNull();
    expect(raw.jump_from_click).not.toHaveBeenCalled();
    expect(s.click(raw, 2, n, 0, 1, 1)).not.toBeNull();
    expect(raw.jump_from_click).toHaveBeenCalledTimes(1);
  });

  it("superseded cursor ids answer [] without calling raw", () => {
    const { raw, s } = setup();
    s.compileOk();
    s.noteCursor(5);
    s.noteCursor(6);
    expect(s.cursor(raw, 5, "main.typ", 1, "hello")).toEqual([]);
    expect(raw.jump_from_cursor).not.toHaveBeenCalled();
    expect(s.cursor(raw, 6, "main.typ", 1, "hello")).toHaveLength(1);
  });
});

describe("jumpState base serial (D-035.1)", () => {
  it("two default instances issue different first serials", () => {
    const firsts = new Set<number>();
    for (let i = 0; i < 5; i++) firsts.add(createJumpState().compileOk());
    expect(firsts.size).toBeGreaterThan(1);
    for (const f of firsts) {
      expect(f).toBeGreaterThanOrEqual(1);
      expect(f).toBeLessThan(2 ** 30 + 1);
    }
  });
  it("uses an explicit base", () => {
    const s = createJumpState(100);
    expect(s.compileOk()).toBe(100);
    expect(s.compileOk()).toBe(101);
    expect(s.serial).toBe(101);
  });
});
