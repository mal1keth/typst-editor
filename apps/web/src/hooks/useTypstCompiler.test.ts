import { afterEach, expect, it, vi } from "vitest";
import { makePdf } from "./useTypstCompiler";

afterEach(() => vi.unstubAllGlobals());

it("makes a PDF from freshly loaded files and the open file's text", async () => {
  const sent: Record<string, unknown>[] = [];
  vi.stubGlobal(
    "Worker",
    class {
      onmessage?: (e: { data: unknown }) => void;
      postMessage(msg: Record<string, unknown>) {
        sent.push(msg);
        this.onmessage?.({ data: { id: msg.id, type: "compiled", success: true, result: new Uint8Array([37]) } });
      }
    },
  );
  const pdf = await makePdf("p", "main.typ", "a.typ", "typed", { shareToken: "s" });
  expect([pdf.type, pdf.size]).toEqual(["application/pdf", 1]);
  expect(sent).toMatchObject([
    { pdf: true, needsMount: true, activeFilePath: "a.typ", activeFileContent: "typed", shareToken: "s" },
  ]);

  // A template's page has no live updates, so its PDF has the files on screen.
  await makePdf("p", "main.typ", "a.typ", "shown", { templateSlug: "t" });
  expect(sent[1]).toMatchObject({ needsMount: false, templateSlug: "t" });
});
