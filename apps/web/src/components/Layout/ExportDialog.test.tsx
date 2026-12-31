// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ExportDialog } from "./ExportDialog";

const downloadBlob = vi.hoisted(() => vi.fn());
vi.mock("@/lib/download", () => ({ downloadBlob }));

let root: Root;
let host: HTMLElement;
const makePdf = vi.fn();
const onClose = vi.fn();
const press = (text: string) => act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === text)!.click());
const fill = (field: HTMLInputElement | HTMLSelectElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<ExportDialog doc={{ pages: [{}, {}] } as never} name="doc" makePdf={makePdf} onClose={onClose} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("makes a PDF of the pages and to the standard chosen, and stays open with the reason when it can't", async () => {
  await fill(host.querySelector("input:not([type=radio])")!, "7");
  await fill(host.querySelector("select")!, "ua-1");
  makePdf.mockRejectedValueOnce(new Error("Write pages between 1 and 2"));
  await press("Export");
  expect(makePdf).toHaveBeenLastCalledWith({ pages: "7", standard: "ua-1" });
  expect(host.querySelector("[role=alert]")!.textContent).toBe("Write pages between 1 and 2");
  expect(onClose).not.toHaveBeenCalled();

  await fill(host.querySelector("input:not([type=radio])")!, "");
  await fill(host.querySelector("select")!, "");
  expect(host.querySelector("[role=alert]")).toBeNull();
  const pdf = new Blob(["%PDF"]);
  makePdf.mockResolvedValueOnce(pdf);
  await press("Export");
  expect(makePdf).toHaveBeenLastCalledWith({ pages: "", standard: undefined });
  expect(downloadBlob).toHaveBeenCalledWith(pdf, "doc.pdf");
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("downloads nothing once it is closed", async () => {
  let finish!: (pdf: Blob) => void;
  makePdf.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  await press("Export");
  await act(async () => root.render(null));
  await act(async () => finish(new Blob()));
  expect(downloadBlob).not.toHaveBeenCalled();
});
