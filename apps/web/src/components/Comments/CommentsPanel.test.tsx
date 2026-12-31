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

let root: Root;
let host: HTMLElement;
let props: Partial<Parameters<typeof CommentsPanel>[0]>;
const collab = {} as CollabState;
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

function Harness({ shareToken }: { shareToken?: string }) {
  const comments = useComments("p", shareToken, true, collab);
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
  vi.spyOn(api.comments, "list").mockResolvedValue(
    only(thread(10), thread(20, {}, [{ body: "<img src=x onerror=alert(1)>" }]), thread(30), thread(40, { path: "b.typ" }), thread(50, { path: "gone.typ" }), thread(60, { resolved: true })),
  );
  await render();
  expect(cards().map((c) => c.dataset.thread)).toEqual(["20", "10", "30", "40", "50"]);
  expect(cards()[2].textContent).toContain("no longer marked");
  expect(cards()[4].textContent).toContain("gone.typ, no longer in the project");
  expect(host.querySelector("img")).toBeNull();
  expect(cards()[0].textContent).toContain("<img src=x onerror=alert(1)>");
  expect(cards()[0].getAttribute("aria-label")).toBe("Ann on “words 20”");
  await click("Resolved");
  expect(cards().map((c) => c.dataset.thread)).toEqual(["60"]);
});

it("reads one thread when the server says that it changed, and all after a sync", async () => {
  const list = vi.spyOn(api.comments, "list").mockResolvedValue(only(thread(10), thread(20)));
  await render("tok");
  list.mockClear();
  list.mockResolvedValueOnce(only(thread(10, {}, [{ body: "new" }])));
  await act(async () => (socket.comments(10), await settled()));
  expect(list.mock.calls).toEqual([["p", "tok", 10]]);
  expect(cards()).toHaveLength(2);
  expect(cards()[1].textContent).toContain("new");
  // Deleted.
  list.mockResolvedValueOnce(only());
  await act(async () => (socket.comments(20), await settled()));
  expect(cards().map((c) => c.dataset.thread)).toEqual(["10"]);
  list.mockResolvedValueOnce(only(thread(70)));
  await act(async () => (socket.sync(), await settled()));
  expect(list).toHaveBeenLastCalledWith("p", "tok", null);
  expect(cards().map((c) => c.dataset.thread)).toEqual(["70"]);
  // Access was taken away.
  list.mockRejectedValueOnce(new ApiError("Access denied", 403));
  await act(async () => (socket.sync(), await settled()));
  expect(cards()).toHaveLength(0);
});

it("keeps what was written when sending fails, and shows the reply that kept a thread from being resolved", async () => {
  const list = vi.spyOn(api.comments, "list").mockResolvedValue(only(thread(10)));
  await render();
  const reply = vi.spyOn(api.comments, "reply").mockRejectedValueOnce(new Error("Failed to fetch"));
  await click("Reply");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Reply");
  await type("my answer");
  await click("Reply", host.querySelector("form")!);
  expect(host.textContent).toContain("Failed to fetch");
  expect(host.querySelector("textarea")!.value).toBe("my answer");
  reply.mockResolvedValueOnce(only(thread(10, {}, [{ body: "my answer", mine: true }])));
  await click("Reply", host.querySelector("form")!);
  expect(host.querySelector("textarea")).toBeNull();
  expect(document.activeElement).toBe(cards()[0]);

  const change = vi.spyOn(api.comments, "change").mockRejectedValueOnce(new ApiError("Somebody has just replied.", 409, "new_reply"));
  list.mockResolvedValue(only(thread(10, {}, [{ body: "my answer" }, { body: "wait" }])));
  await click("Resolve");
  expect(change).toHaveBeenLastCalledWith("p", undefined, 10, { resolved: true, seen: 11 });
  expect(host.textContent).toContain("Somebody has just replied.");
  expect(cards()[0].textContent).toContain("wait");
});

it("offers to change and delete only what the server allows, and starts a thread from a draft", async () => {
  vi.spyOn(api.comments, "list").mockResolvedValue(only(thread(10, {}, [{ mine: true }]), thread(20, {}, [])));
  const draft = { path: "main.typ", anchor: { lineage: "L", start: [1, 3], end: [1, 4] }, words: ["a", "picked", "b"] } as const;
  props = { draft: draft as never, onDraftEnd: vi.fn(), onSelect: vi.fn() };
  await render();
  const count = (text: string) => [...host.querySelectorAll("button")].filter((b) => b.textContent === text).length;
  expect([count("Edit"), count("Delete")]).toEqual([1, 1]);
  const start = vi.spyOn(api.comments, "start").mockResolvedValue(only(thread(90)));
  await type("look here");
  await click("Comment");
  expect(start).toHaveBeenCalledWith("p", undefined, { ...draft, body: "look here" });
  expect(props.onDraftEnd).toHaveBeenCalled();
  expect(props.onSelect).toHaveBeenCalledWith(90);
});
