import "@/test/dom";
import { beforeEach, describe, expect, it } from "vitest";
import { highlightCss, HoverHighlight } from "./HoverHighlight";

function host() {
  const h = document.createElement("div");
  document.body.appendChild(h);
  return h;
}

describe("highlightCss", () => {
  it("is exact", () => {
    expect(highlightCss({ x: 1.5, y: 2, w: 30, h: 12 })).toBe(
      "position:absolute;z-index:1;pointer-events:none;forced-color-adjust:none;mix-blend-mode:lighten;background-color:#f75c2f;left:calc(var(--pt) * 1.5);top:calc(var(--pt) * 2);width:calc(var(--pt) * 30);height:calc(var(--pt) * 12);",
    );
  });
});

describe("HoverHighlight", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("show adds one marked, hidden node", () => {
    const hl = new HoverHighlight();
    const h = host();
    hl.show({ page: 3, box: { x: 1, y: 2, w: 3, h: 4 } }, h);
    expect(h.children).toHaveLength(1);
    const el = h.children[0];
    expect(el.getAttribute("data-hover-highlight")).toBe("");
    expect(el.getAttribute("aria-hidden")).toBe("true");
    expect(hl.page).toBe(3);
  });

  it("show on the same host reuses the node", () => {
    const hl = new HoverHighlight();
    const h = host();
    hl.show({ page: 0, box: { x: 1, y: 2, w: 3, h: 4 } }, h);
    const first = h.children[0];
    hl.show({ page: 0, box: { x: 5, y: 6, w: 7, h: 8 } }, h);
    expect(h.children).toHaveLength(1);
    expect(h.children[0]).toBe(first);
  });

  it("show on another host moves it", () => {
    const hl = new HoverHighlight();
    const h1 = host();
    const h2 = host();
    hl.show({ page: 0, box: { x: 1, y: 2, w: 3, h: 4 } }, h1);
    hl.show({ page: 1, box: { x: 1, y: 2, w: 3, h: 4 } }, h2);
    expect(h1.querySelector("[data-hover-highlight]")).toBeNull();
    expect(h2.querySelectorAll("[data-hover-highlight]")).toHaveLength(1);
  });

  it("clear removes it and is idempotent", () => {
    const hl = new HoverHighlight();
    const h = host();
    hl.show({ page: 0, box: { x: 1, y: 2, w: 3, h: 4 } }, h);
    hl.clear();
    expect(document.querySelector("[data-hover-highlight]")).toBeNull();
    expect(hl.page).toBeNull();
    expect(() => hl.clear()).not.toThrow();
  });
});
