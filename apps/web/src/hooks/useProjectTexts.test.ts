import "@/test/dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { FileEntry } from "@/lib/api";
import { useProjectTexts } from "./useProjectTexts";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps the last text of a file that was left, until the server's texts are read again", async () => {
  vi.useFakeTimers();
  const server = { "a.typ": "a", "b.typ": "b" };
  const fetch = vi.fn(async () => Response.json({ files: Object.entries(server).map(([path, content]) => ({ path, content, binary: false })) }));
  vi.stubGlobal("fetch", fetch);
  let text = "a";
  const live = () => ({ text, cursor: 0 });
  let read!: () => ReadonlyMap<string, string>;
  const Probe = ({ files, active }: { files: FileEntry[]; active: string }) => {
    [read] = useProjectTexts("/files", files, active, live);
    return null;
  };
  const root = createRoot(document.createElement("div"));
  const files: FileEntry[] = [];
  const show = (files: FileEntry[], active: string) => act(async () => root.render(createElement(Probe, { files, active })));

  await show(files, "a.typ");
  expect(Object.fromEntries(read())).toEqual({ "a.typ": "a", "b.typ": "b" });
  text = "a edited";
  await act(async () => vi.advanceTimersByTime(400));
  text = "b";
  await show(files, "b.typ");
  expect(Object.fromEntries(read())).toEqual({ "a.typ": "a edited", "b.typ": "b" });
  expect(fetch).toHaveBeenCalledTimes(1);

  server["a.typ"] = "a from someone else";
  await show([], "b.typ");
  expect(read().get("a.typ")).toBe("a from someone else");
  await act(async () => root.unmount());
  vi.useRealTimers();
});
