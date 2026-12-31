// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useComments } from "@/hooks/useComments";
import { api, ApiError, type Comments, type CommentThread } from "@/lib/api";
import type { CollabState } from "@/lib/collaboration/yjs-setup";
import { CommentsPanel } from "./CommentsPanel";

const socket = vi.hoisted(() => ({ sync: () => {}, comments: (() => {}) as (thread: number | null) => void }));
vi.mock("@/lib/collaboration/yjs-setup", () => ({
  textSource: () => ({
    synced: () => true,
    onSync: (f: () => void) => ((socket.sync = f), () => {}),
    onComments: (f: (thread: number | null) => void) => ((socket.comments = f), () => {}),
  }),
}));

const thread = (id: number, more: Partial<CommentThread> = {}, replies: Partial<CommentThread["comments"][0]>[] = []): CommentThread => ({
  id, path: "main.typ", anchor: { lineage: "L", start: [1, 0], end: [1, 2] }, words: ["", `words ${id}`, ""], resolved: false,
  comments: [{}, ...replies].map((c, i) => ({ id: id + i, author: "Ann", mine: false, body: `body ${id + i}`, createdAt: "2026-12-31T10:00:00.000Z", edited: false, ...c })),
  ...more,
});
const only = (...threads: CommentThread[]): Comments => ({ threads, admin: false });
/** What the server has. */
let stored: CommentThread[];

let root: Root;
let host: HTMLElement;
let closed = false;
let props: Partial<Parameters<typeof CommentsPanel>[0]>;
const collab = {} as CollabState;
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

function Harness({ shareToken }: { shareToken?: string }) {
  const comments = useComments("p", shareToken, true, collab);
  if (closed) return null;
  return (
    <CommentsPanel
      projectId="p" shareToken={shareToken} comments={comments} activeFilePath="main.typ" paths={["main.typ", "b.typ"]} placed={[20, 10]}
      selected={null} onSelect={() => {}} onShow={() => {}} draft={null} onDraftEnd={() => {}} onClose={() => {}} {...props}
    />
  );
}
const render = (shareToken?: string) => act(async () => (root.render(<Harness shareToken={shareToken} />), await settled()));
const button = (text: string, within: ParentNode = host) =>
  [...within.querySelectorAll<HTMLElement>("button, label")].find((el) => el.textContent === text);
const click = (text: string, within?: ParentNode) => act(async () => (button(text, within)!.click(), await settled()));
const type = (text: string) =>
  act(async () => {
    const area = host.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
const cards = () => [...host.querySelectorAll("article")];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.scrollIntoView = () => {};
  props = {};
  stored = [];
  vi.spyOn(api.comments, "list").mockImplementation(async (_p, _token, thread) => only(...stored.filter((t) => thread === null || t.id === thread)));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("lists the open file's threads in the order of its text, says why one has no mark, and shows text as text", async () => {
  stored = [thread(10), thread(20, {}, [{ body: "<img src=x onerror=alert(1)>" }]), thread(30), thread(40, { path: "b.typ" }), thread(50, { path: "gone.typ" }), thread(60, { resolved: true })];
  await render();
  expect(cards().map((c) => c.dataset.thread)).toEqual(["20", "10", "30", "40", "50"]);
  expect(cards()[2].textContent).toContain("no longer marked");
  expect(cards().map((c) => c.querySelector("button")!.disabled)).toEqual([false, false, true, false, true]);
  expect(cards()[4].textContent).toContain("gone.typ, no longer in the project");
  expect(host.querySelector("img")).toBeNull();
  expect(cards()[0].textContent).toContain("<img src=x onerror=alert(1)>");
  expect(cards()[0].getAttribute("aria-label")).toBe("Ann on “words 20”");
  await click("Resolved");
  expect(cards().map((c) => c.dataset.thread)).toEqual(["60"]);
  // While the marks aren't placed yet, nothing is said to be gone.
  props = { placed: null };
  await render();
  await click("Open");
  expect(host.textContent).not.toContain("no longer marked");
});

it("reads one thread when the server says that it changed, and all after a sync", async () => {
  const list = vi.mocked(api.comments.list);
  stored = [thread(10), thread(20)];
  await render("tok");
  list.mockClear();
  stored = [thread(10, {}, [{ body: "new" }]), thread(20, {}, [{ body: "not told of" }])];
  await act(async () => (socket.comments(10), await settled()));
  expect(list.mock.calls).toEqual([["p", "tok", 10]]);
  expect(cards()).toHaveLength(2);
  expect(cards()[1].textContent).toContain("new");
  expect(cards()[0].textContent).not.toContain("not told of");
  stored = [thread(10)];
  await act(async () => (socket.comments(20), await settled()));
  expect(cards().map((c) => c.dataset.thread)).toEqual(["10"]);
  stored = [thread(70)];
  await act(async () => (socket.sync(), await settled()));
  expect(list).toHaveBeenLastCalledWith("p", "tok", null);
  expect(cards().map((c) => c.dataset.thread)).toEqual(["70"]);
  // Access was taken away.
  list.mockRejectedValueOnce(new ApiError("Access denied", 403));
  await act(async () => (socket.sync(), await settled()));
  expect(cards()).toHaveLength(0);
});

it("keeps what was written when sending fails or the thread is resolved meanwhile", async () => {
  stored = [thread(10), thread(20)];
  await render();
  const card = () => host.querySelector<HTMLElement>('[data-thread="10"]')!;
  const reply = vi.spyOn(api.comments, "reply").mockRejectedValueOnce(new Error("Failed to fetch"));
  await click("Reply", card());
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Reply");
  await type("my answer");
  await click("Reply", host.querySelector("form")!);
  expect(host.textContent).toContain("Failed to fetch");
  // Another thread is answered as well, and the first one resolved.
  await click("Reply", cards()[0]);
  stored = [thread(10, { resolved: true }), thread(20)];
  await act(async () => (socket.comments(10), await settled()));
  expect(card().querySelector("textarea")!.value).toBe("my answer");
  stored = [thread(10, {}, [{ body: "my answer", mine: true }]), thread(20)];
  reply.mockResolvedValueOnce(only(stored[0]));
  await click("Reply", card().querySelector("form")!);
  expect(card().querySelector("textarea")).toBeNull();
  expect(document.activeElement).toBe(card());
});

it("shows the reply that kept a thread from being resolved", async () => {
  stored = [thread(10, {}, [{ body: "one" }])];
  await render();
  stored = [thread(10, {}, [{ body: "one" }, { body: "wait" }])];
  const change = vi.spyOn(api.comments, "change").mockRejectedValueOnce(new ApiError("Somebody has just replied.", 409, "new_reply"));
  await click("Resolve");
  expect(change).toHaveBeenLastCalledWith("p", undefined, 10, { resolved: true, seen: 11 });
  expect(host.textContent).toContain("Somebody has just replied.");
  expect(cards()[0].textContent).toContain("wait");
});

it("offers to change and delete only what the server allows, and starts a thread from a draft", async () => {
  stored = [thread(10, {}, [{ mine: true }]), thread(20)];
  const draft = (word: string) => ({ path: "main.typ", anchor: { lineage: "L", start: [1, 3], end: [1, word.length] }, words: ["a", word, "b"] }) as never;
  props = { draft: draft("picked"), onDraftEnd: vi.fn(), onSelect: vi.fn() };
  await render();
  const count = (text: string) => [...host.querySelectorAll("button")].filter((b) => b.textContent === text).length;
  expect([count("Edit"), count("Delete")]).toEqual([1, 1]);
  await type("look here");
  // Another passage is picked: the text goes along.
  props = { ...props, draft: draft("another") };
  await render();
  expect(document.activeElement).toBe(host.querySelector("textarea"));
  const start = vi.spyOn(api.comments, "start").mockImplementation(async () => only(...(stored = [thread(90)])));
  await click("Comment");
  expect(start).toHaveBeenCalledWith("p", undefined, { ...(draft("another") as object), body: "look here" });
  expect(props.onDraftEnd).toHaveBeenCalled();
  expect(props.onSelect).toHaveBeenCalledWith(90);
});

it("keeps what is being written while the list is closed, until it is sent or cancelled", async () => {
  stored = [thread(10)];
  props = { draft: { path: "main.typ", anchor: stored[0].anchor, words: ["", "picked", ""] } };
  await render();
  await type("a new one");
  await click("Reply", cards()[0]);
  const texts = () => [...host.querySelectorAll("textarea")].map((area) => area.value);
  const area = cards()[0].querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "a reply");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  closed = true;
  await render();
  expect(texts()).toEqual([]);
  closed = false;
  await render();
  expect(texts()).toEqual(["a new one", "a reply"]);
  await click("Cancel", cards()[0]);
  await click("Reply", cards()[0]);
  expect(texts()).toEqual(["a new one", ""]);
});
