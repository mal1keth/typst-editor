import "@/test/dom";
import { afterEach, describe, expect, it } from "vitest";
import { KBD_NAV_CLASS, trackKeyboardNav } from "./keyboardNav";

const kbdNav = () => document.documentElement.classList.contains(KBD_NAV_CLASS);
const tab = (target: EventTarget, init: KeyboardEventInit = {}) =>
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true, ...init }),
  );

let stop: (() => void) | null = null;
const cleanups: (() => void)[] = [];
afterEach(() => {
  stop?.();
  stop = null;
  for (const c of cleanups.splice(0)) c();
});

function button() {
  const b = document.createElement("button");
  document.body.append(b);
  cleanups.push(() => b.remove());
  return b;
}

describe("trackKeyboardNav", () => {
  it("Tab and Shift+Tab set kbd-nav; pointerdown and mousedown clear it", () => {
    stop = trackKeyboardNav();
    expect(kbdNav()).toBe(false);

    tab(document.body);
    expect(kbdNav()).toBe(true);
    document.body.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
    expect(kbdNav()).toBe(false);

    tab(document.body, { shiftKey: true });
    expect(kbdNav()).toBe(true);
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(kbdNav()).toBe(false);

    // Other keys leave it alone.
    tab(document.body);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(kbdNav()).toBe(true);
  });

  it("a Tab consumed without moving focus doesn't count; one that moves focus does", () => {
    stop = trackKeyboardNav();
    const a = button();
    const b = button();
    a.focus();

    // Consumed in place (the code editor indenting).
    const indent = (e: Event) => e.preventDefault();
    a.addEventListener("keydown", indent);
    tab(a);
    a.removeEventListener("keydown", indent);
    expect(kbdNav()).toBe(false);

    // Handled by moving focus itself (a menu closing back to its button).
    const trap = (e: Event) => {
      e.preventDefault();
      b.focus();
    };
    a.addEventListener("keydown", trap);
    tab(a);
    a.removeEventListener("keydown", trap);
    expect(kbdNav()).toBe(true);

    // Consumed in place while already in keyboard mode: stays on.
    b.addEventListener("keydown", indent);
    tab(b);
    b.removeEventListener("keydown", indent);
    expect(kbdNav()).toBe(true);
  });

  it("stopping removes the class and the listeners", () => {
    stop = trackKeyboardNav();
    tab(document.body);
    stop();
    stop = null;
    expect(kbdNav()).toBe(false);
    tab(document.body);
    expect(kbdNav()).toBe(false);
  });
});
