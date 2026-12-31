import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { Field } from "@/components/ui/Field";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { downloadBlob } from "@/lib/download";
import { exportPages, type PageFormat } from "@/lib/exportPages";
import { pagesHelp, parsePages } from "@/lib/parsePages";
import type { RenderDoc } from "@/lib/render-doc";
import type { PdfOptions } from "@/workers/exportPdf";

const formats = [
  { value: "pdf", label: "PDF" },
  { value: "png", label: "PNG" },
  { value: "svg", label: "SVG" },
] as const;

/** What Typst can hold a PDF to, by the name it has for it. */
export const standards: { group: string; options: Record<string, string> }[] = [
  { group: "For archives (recommended)", options: { "a-2u": "PDF/A-2u: fixed look, searchable text" } },
  {
    group: "Other standards for archives",
    options: {
      "a-2b": "PDF/A-2b: as 2u, but some text may not be searchable",
      "a-2a": "PDF/A-2a: as 2u, and for screen readers",
      "a-1b": "PDF/A-1b: for software from before 2006",
      "a-1a": "PDF/A-1a: as 1b, and for screen readers",
      "a-3b": "PDF/A-3b: as 2b, may have files attached",
      "a-3u": "PDF/A-3u: as 2u, may have files attached",
      "a-3a": "PDF/A-3a: as 2a, may have files attached",
      "a-4": "PDF/A-4: the newest, a PDF 2.0",
      "a-4f": "PDF/A-4f: as 4, may have files attached",
      "a-4e": "PDF/A-4e: as 4, for engineering",
    },
  },
  { group: "For screen readers", options: { "ua-1": "PDF/UA-1: images and formulas need a description" } },
  { group: "Other versions of PDF", options: { "2.0": "PDF 2.0", "1.6": "PDF 1.6", "1.5": "PDF 1.5", "1.4": "PDF 1.4" } },
];

interface Props {
  doc: RenderDoc;
  name: string;
  makePdf: (options: PdfOptions) => Promise<Blob>;
  onClose: () => void;
}

/** Downloads the document as a PDF of some pages or to a standard, or pages of the preview as images. */
export function ExportDialog({ doc, name, makePdf, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [format, setFormat] = useState<PageFormat | "pdf">("pdf");
  const [range, setRange] = useState("");
  const [standard, setStandard] = useState("");
  const standardId = useId();
  const errorId = useId();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const count = doc.pages.length;

  const abort = useRef<AbortController>(null);
  useEffect(() => {
    ref.current?.showModal();
    return () => abort.current?.abort();
  }, []);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    // A PDF is made of the text as it is now, which may have other pages than the preview.
    const pages = format === "pdf" ? [] : parsePages(range, count);
    if (!pages) return setError(pagesHelp(count));
    setError("");
    setBusy(true);
    const { signal } = (abort.current = new AbortController());
    try {
      if (format === "pdf") {
        const pdf = await makePdf({ pages: range, standard: standard || undefined });
        if (!signal.aborted) downloadBlob(pdf, `${name}.pdf`);
      } else await exportPages(doc, format, pages, name, signal);
      if (!signal.aborted) onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={ref}
      aria-label="Export"
      onClose={onClose}
      className="m-auto w-full max-w-80 rounded-card border border-raised-edge bg-raised p-4 text-ink shadow-raised backdrop:bg-black/50"
    >
      <form noValidate onSubmit={onSubmit} className="flex flex-col gap-4">
        <h2 className="text-[15px] font-semibold">Export</h2>
        {/* As a flex item itself, a fieldset doesn't stretch its options to its height. */}
        <div>
          <SegmentedControl label="Format" options={formats} value={format} onChange={setFormat} className="w-full" />
        </div>
        <Field
          label="Pages"
          size="sm"
          aria-describedby={error ? errorId : undefined}
          value={range}
          placeholder={count > 1 ? `1-${count}` : "1"}
          hint={`Counted from the first page, whatever number is printed on it.${format !== "pdf" && count > 1 ? " Several pages come as a .zip." : ""}`}
          onChange={(e) => {
            setRange(e.target.value);
            setError("");
          }}
        />
        {format === "pdf" && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor={standardId} className="text-[13px] font-medium text-ink">Standard</label>
            <select
              id={standardId}
              value={standard}
              onChange={(e) => {
                setStandard(e.target.value);
                setError("");
              }}
              className="h-10 w-full rounded-control border border-control bg-surface px-2 text-base text-ink sm:text-sm"
            >
              <option value="">None (PDF 1.7)</option>
              {standards.map(({ group, options }) => (
                <optgroup key={group} label={group}>
                  {Object.entries(options).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </optgroup>
              ))}
            </select>
          </div>
        )}
        {error && (
          <p id={errorId} role="alert" className="max-h-60 overflow-y-auto text-[13px] break-words whitespace-pre-wrap text-danger">{error}</p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" loading={busy}>Export</Button>
        </div>
      </form>
    </dialog>
  );
}
