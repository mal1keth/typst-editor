import { describe, expect, it, vi } from "vitest";
import { createJumpState, type RawJump } from "./jumpState";

function fakeRaw() {
  return {
    jump_from_click: vi.fn(),
    jump_from_cursor: vi.fn(),
    clear_jump: vi.fn(),
    text_at: vi.fn((...args: number[]): unknown => (args.length >= 0 ? { x: 1, y: 2, w: 3, h: 4 } : null)),
  };
}

function withoutTextAt(): RawJump {
  const raw: Partial<ReturnType<typeof fakeRaw>> = fakeRaw();
  delete raw.text_at;
  return raw as unknown as RawJump;
}

function setup() {
  const raw = fakeRaw();
  const st = createJumpState(100);
  const s = st.compileOk();
  return { raw, st, s, r: raw as unknown as RawJump };
}

describe("jumpState textAtSupported", () => {
  it("is true only with a text_at function", () => {
    const { st, r } = { st: createJumpState(100), r: fakeRaw() as unknown as RawJump };
    expect(st.textAtSupported(r)).toBe(true);
    expect(st.textAtSupported(withoutTextAt())).toBe(false);
    expect(st.textAtSupported(null)).toBe(false);
  });
});

describe("jumpState textAt", () => {
  it("answers the newest id with the box", () => {
    const { raw, st, s, r } = setup();
    st.noteTextAt(5);
    expect(st.textAt(r, 5, s, 0, 10, 20)).toEqual({ x: 1, y: 2, w: 3, h: 4 });
    expect(raw.text_at).toHaveBeenCalledTimes(1);
    expect(raw.text_at).toHaveBeenCalledWith(0, 10, 20);
  });

  it("drops superseded ids", () => {
    const { raw, st, s, r } = setup();
    st.noteTextAt(5);
    st.noteTextAt(6);
    expect(st.textAt(r, 5, s, 0, 1, 1)).toBeNull();
    expect(raw.text_at).not.toHaveBeenCalled();
    expect(st.textAt(r, 6, s, 0, 1, 1)).toEqual({ x: 1, y: 2, w: 3, h: 4 });
  });

  it("a compile that arrived after the request wins", () => {
    const { raw, st, s, r } = setup();
    st.noteTextAt(5);
    st.noteCompileArrival();
    expect(st.textAt(r, 5, s, 0, 1, 1)).toBeNull();
    expect(raw.text_at).not.toHaveBeenCalled();
    st.noteCompileArrival();
    st.noteTextAt(7);
    expect(st.textAt(r, 7, s, 0, 1, 1)).toEqual({ x: 1, y: 2, w: 3, h: 4 });
  });

  it("serial 0, undefined or stale never answers", () => {
    const { raw, st, s, r } = setup();
    st.noteTextAt(1);
    expect(st.textAt(r, 1, 0, 0, 1, 1)).toBeNull();
    expect(st.textAt(r, 1, undefined as unknown as number, 0, 1, 1)).toBeNull();
    expect(st.textAt(r, 1, s + 1, 0, 1, 1)).toBeNull();
    expect(raw.text_at).not.toHaveBeenCalled();
  });

  it("missing or throwing text_at gives null", () => {
    const { raw, st, s } = setup();
    st.noteTextAt(1);
    expect(st.textAt(withoutTextAt(), 1, s, 0, 1, 1)).toBeNull();
    raw.text_at.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(st.textAt(raw as unknown as RawJump, 1, s, 0, 1, 1)).toBeNull();
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["NaN x", { x: NaN, y: 2, w: 3, h: 4 }],
    ["zero w", { x: 1, y: 2, w: 0, h: 4 }],
    ["negative h", { x: 1, y: 2, w: 3, h: -1 }],
    ["string x", { x: "1", y: 2, w: 3, h: 4 }],
    ["infinite w", { x: 1, y: 2, w: Infinity, h: 4 }],
  ])("rejects a bad result: %s", (_n, result) => {
    const { raw, st, s, r } = setup();
    raw.text_at.mockReturnValue(result);
    st.noteTextAt(1);
    expect(st.textAt(r, 1, s, 0, 1, 1)).toBeNull();
  });

  it("returns a fresh object with only the four fields", () => {
    const { raw, st, s, r } = setup();
    const result = { x: 1, y: 2, w: 3, h: 4, z: 9 };
    raw.text_at.mockReturnValue(result);
    st.noteTextAt(1);
    const box = st.textAt(r, 1, s, 0, 1, 1);
    expect(box).not.toBe(result);
    expect(Object.keys(box ?? {}).sort()).toEqual(["h", "w", "x", "y"]);
    expect(box).toEqual({ x: 1, y: 2, w: 3, h: 4 });
  });

  it("reset clears the serial", () => {
    const { raw, st, r } = setup();
    st.reset(r);
    st.noteTextAt(1);
    expect(st.textAt(r, 1, 0, 0, 1, 1)).toBeNull();
    expect(raw.text_at).not.toHaveBeenCalled();
  });
});
