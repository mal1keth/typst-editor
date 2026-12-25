import type { createOutline } from "@/lib/outline";

// Off the main thread: parsing a megabyte of Typst takes a few hundred milliseconds.
// Imported here so that messages sent while the parser is still loading are not lost.
const outline = import("@/lib/outline").then((m) => m.createOutline());
self.onmessage = async (e: MessageEvent<Parameters<ReturnType<typeof createOutline>>>) =>
  self.postMessage((await outline)(...e.data));
