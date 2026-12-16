import { describe, expect, it } from "vitest";
import { markerCss, samePoint } from "./JumpMarker";

describe("JumpMarker pure parts", () => {
  it("samePoint uses a 0.01 pt tolerance on one page", () => {
    expect(samePoint({ page: 0, x: 10, y: 20 }, { page: 0, x: 10.005, y: 19.995 })).toBe(true);
    expect(samePoint({ page: 0, x: 10, y: 20 }, { page: 0, x: 10.02, y: 20 })).toBe(false);
    expect(samePoint({ page: 0, x: 10, y: 20 }, { page: 1, x: 10, y: 20 })).toBe(false);
  });
  it("hidden and shown styles differ in opacity and transition only", () => {
    expect(markerCss(false)).toContain("opacity:0;transform:scaleX(0.3)");
    expect(markerCss(true)).toContain("opacity:1;transform:none");
    expect(markerCss(true)).toContain("pointer-events:none");
    expect(markerCss(true)).toContain("var(--accent)");
  });
});
