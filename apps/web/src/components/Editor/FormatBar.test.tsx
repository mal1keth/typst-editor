import "@/test/dom";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { typstLanguage } from "./editorTheme";
import { FormatBar } from "./FormatBar";

let root: Root;
let host: HTMLElement;
let view: EditorView;

const named = (label: string) => document.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!;
const menu = () => document.querySelector<HTMLElement>('[role="menu"]');
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const label = (el: Element | null) => el?.getAttribute("aria-label") ?? el?.textContent;
const focused = () => label(document.activeElement);
const click = (el: HTMLElement) => act(async () => el.click());
const key = (name: string) =>
  act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
const select = (text: string) => {
  const from = view.state.doc.toString().indexOf(text);
  view.dispatch({ selection: { anchor: from, head: from + text.length } });
};
const notice = () => host.querySelector('[role="status"]')!.textContent;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  const editor = document.body.appendChild(document.createElement("div"));
  view = new EditorView({
    state: EditorState.create({ doc: "One two three.\n\n#figure(rect()) <box>\n", extensions: [typstLanguage()] }),
    parent: editor,
  });
  root = createRoot(host);
  await act(async () => root.render(<FormatBar getView={() => view} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  view.destroy();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("FormatBar", () => {
  it("lists its buttons, with the shortcut in the title where there is one", () => {
    expect([...host.querySelectorAll("button")].map((b) => b.title)).toEqual([
      "Text style",
      "Bold (Ctrl+B)",
      "Italic (Ctrl+I)",
      "Underline (Ctrl+U)",
      "Heading",
      "Bullet list",
      "Numbered list",
      "Math",
      "Code",
      "Reference",
      "Comment (Ctrl+/)",
    ]);
    expect([...host.querySelectorAll("[aria-haspopup]")].map(label)).toEqual(["Text style", "Heading", "Reference"]);
  });

  it.each([
    ["Bold", "One *two* three."],
    ["Italic", "One _two_ three."],
    ["Underline", "One #underline[two] three."],
    ["Bullet list", "- One two three."],
    ["Numbered list", "+ One two three."],
    ["Code", "One `two` three."],
    ["Comment", "// One two three."],
  ])("%s formats the selection and returns to the editor", async (button, line) => {
    select("two");
    await click(named(button));
    expect(view.state.doc.line(1).text).toBe(line);
    expect(view.dom.contains(document.activeElement)).toBe(true);
  });

  it("Math makes the selection an equation", async () => {
    view.dispatch({ changes: { from: 0, insert: "Let x be. " } });
    select("x");
    await click(named("Math"));
    expect(view.state.doc.line(1).text).toBe("Let $x$ be. One two three.");
  });

  it("is one tab stop and moves along the bar with the arrow keys, Home and End", async () => {
    const stops = () => [...host.querySelectorAll<HTMLElement>("button")].filter((b) => b.tabIndex === 0).map(label);
    expect(stops()).toEqual(["Text style"]);
    await act(async () => named("Text style").focus());
    await key("ArrowRight");
    expect(focused()).toBe("Bold");
    expect(stops()).toEqual(["Bold"]);
    await key("Home");
    await key("ArrowLeft");
    expect(focused()).toBe("Comment");
    await key("ArrowRight");
    expect(focused()).toBe("Text style");
    await key("End");
    expect(focused()).toBe("Comment");
  });

  it("walks the style menu: colours are one stop up and down, and a row left and right", async () => {
    await click(named("Text style"));
    expect(menu()!.getAttribute("aria-label")).toBe("Text style");
    expect(named("Text style").getAttribute("aria-expanded")).toBe("true");
    expect(items().map(label)).toEqual([
      "Strikethrough", "Highlight", "Superscript", "Subscript", "Small caps", "Red", "Orange", "Green", "Blue", "Purple", "Gray",
      "Font Libertinus Serif", "Font New Computer Modern", "Font Noto Sans", "Font DejaVu Sans Mono",
    ]);
    expect(focused()).toBe("Strikethrough");
    await key("ArrowUp");
    expect(focused()).toBe("Font DejaVu Sans Mono");
    for (let i = 0; i < 4; i++) await key("ArrowUp");
    expect(focused()).toBe("Red");
    await key("ArrowLeft");
    expect(focused()).toBe("Gray");
    await key("ArrowRight");
    await key("ArrowRight");
    expect(focused()).toBe("Orange");
    await key("ArrowDown");
    expect(focused()).toBe("Font Libertinus Serif");
  });

  it.each(["Escape", "Tab"])("closes the menu on %s and focuses its button", async (name) => {
    await click(named("Heading"));
    expect(items().map((i) => i.textContent)).toEqual([
      "Normal textCtrl+Alt+0", "Heading 1Ctrl+Alt+1", "Heading 2Ctrl+Alt+2", "Heading 3Ctrl+Alt+3",
      "Heading 4Ctrl+Alt+4", "Heading 5Ctrl+Alt+5", "Heading 6Ctrl+Alt+6",
    ]);
    await key(name);
    expect(menu()).toBeNull();
    expect(focused()).toBe("Heading");
  });

  it("closes the menu on a press outside and on its own button, but not on a press inside", async () => {
    const press = (el: HTMLElement) => act(async () => void el.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true })));
    await click(named("Heading"));
    await press(items()[1]!);
    expect(menu()).not.toBeNull();
    await press(document.body);
    expect(menu()).toBeNull();
    expect(view.dom.contains(document.activeElement)).toBe(true);
    await click(named("Heading"));
    await press(named("Heading"));
    expect(menu()).not.toBeNull();
    await click(named("Heading"));
    expect(menu()).toBeNull();
    await click(named("Heading"));
    await click(named("Text style"));
    expect(menu()!.getAttribute("aria-label")).toBe("Text style");
  });

  it("closes the menu when the page scrolls or the focus leaves, but not when the menu itself scrolls", async () => {
    const scroll = (el: HTMLElement) => act(async () => void el.dispatchEvent(new window.Event("scroll")));
    await click(named("Heading"));
    await scroll(menu()!);
    expect(menu()).not.toBeNull();
    await scroll(document.body);
    expect(menu()).toBeNull();
    await click(named("Heading"));
    await act(async () => named("Heading").focus());
    expect(menu()).not.toBeNull();
    await act(async () => items()[0]!.focus());
    await act(async () => named("Bold").focus());
    expect(menu()).toBeNull();
    expect(focused()).toBe("Bold");
  });

  it("applies a menu's item", async () => {
    select("two");
    await click(named("Text style"));
    await click(items()[0]!);
    expect(menu()).toBeNull();
    expect(view.state.doc.line(1).text).toBe("One #strike[two] three.");
    await click(named("Heading"));
    await click(items()[2]!);
    expect(view.state.doc.line(1).text).toBe("== One #strike[two] three.");
    select("three");
    await click(named("Text style"));
    await click(named("Blue"));
    expect(view.state.doc.line(1).text).toBe("== One #strike[two] #text(fill: blue)[three].");
  });

  it("offers the file's labels as references, or says how to add one", async () => {
    view.dispatch({ selection: { anchor: 13 } });
    await click(named("Reference"));
    expect(items().map(label)).toEqual(["Insert @", "@box"]);
    expect(menu()!.hasAttribute("aria-describedby")).toBe(false);
    await click(items()[1]!);
    expect(view.state.doc.line(1).text).toBe("One two three @box.");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length } });
    await click(named("Reference"));
    expect(items().map(label)).toEqual(["Insert @"]);
    expect(document.getElementById(menu()!.getAttribute("aria-describedby")!)!.textContent).toContain("No labels yet");
  });

  it("adds the references of the project's other files to the menu", async () => {
    await act(async () => root.render(<FormatBar getView={() => view} otherReferences={async () => ["knuth84", "box"]} />));
    await click(named("Reference"));
    expect(items().map(label)).toEqual(["Insert @", "@box", "@knuth84"]);
  });

  it("lists the project's own fonts after the app's", async () => {
    await act(async () => root.render(<FormatBar getView={() => view} projectFonts={["My Font", "Noto Sans"]} />));
    await click(named("Text style"));
    expect(items().map(label).slice(-2)).toEqual(["Font DejaVu Sans Mono", "Font My Font"]);
  });

  it("shows the cursor's place in the preview", async () => {
    const show = vi.fn();
    await act(async () => root.render(<FormatBar getView={() => view} onShowInPreview={show} />));
    view.dispatch({ selection: { anchor: 5 } });
    await click(named("Show cursor in preview"));
    expect(show.mock.calls[0]![0]).toBe(5);
    expect(show.mock.calls[0]![1]()).toBe(view.state.doc.toString());
  });

  it("says for 3 seconds why it can't format, also when a shortcut was refused", async () => {
    vi.useFakeTimers();
    select("figure");
    await click(named("Bold"));
    const reason = "Can't format this selection here.";
    expect(notice()).toBe(reason);
    await act(async () => void vi.advanceTimersByTime(2000));
    await click(named("Bold"));
    await act(async () => void vi.advanceTimersByTime(2999));
    expect(notice()).toBe(reason);
    await act(async () => void vi.advanceTimersByTime(1));
    expect(notice()).toBe("");
    const refused = (from: Element) =>
      act(async () => void from.dispatchEvent(new window.CustomEvent("tp-format-refused", { bubbles: true, detail: { reason: "a label is inside" } })));
    await refused(document.body);
    expect(notice()).toBe("");
    await refused(view.contentDOM);
    expect(notice()).toBe("Labels can't be formatted.");
  });
});
