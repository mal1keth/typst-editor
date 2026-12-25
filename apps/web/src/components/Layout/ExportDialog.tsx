import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { Field } from "@/components/ui/Field";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { exportPages, parsePages, type PageFormat } from "@/lib/exportPages";
import type { RenderDoc } from "@/lib/render-doc";

const formats = [
  { value: "png", label: "PNG" },
  { value: "svg", label: "SVG" },
] as const;

/** Downloads pages of the preview's document as images. */
export function ExportDialog({ doc, name, onClose }: { doc: RenderDoc; name: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [format, setFormat] = useState<PageFormat>("png");
  const [range, setRange] = useState("");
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
    const pages = parsePages(range, count);
    if (!pages) return setError(`Write pages between 1 and ${count}, for example 1-${count}.`);
    setBusy(true);
    const { signal } = (abort.current = new AbortController());
    try {
      await exportPages(doc, format, pages, name, signal);
      if (!signal.aborted) onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={ref}
      aria-label="Export pages as images"
      onClose={onClose}
      className="m-auto w-full max-w-80 rounded-card border border-raised-edge bg-raised p-4 text-ink shadow-raised backdrop:bg-black/50"
    >
      <form noValidate onSubmit={onSubmit} className="flex flex-col gap-4">
        <h2 className="text-[15px] font-semibold">Export pages as images</h2>
        {/* As a flex item itself, a fieldset doesn't stretch its options to its height. */}
        <div>
          <SegmentedControl label="Format" options={formats} value={format} onChange={setFormat} className="w-full" />
        </div>
        <Field
          label="Pages"
          size="sm"
          value={range}
          placeholder={count > 1 ? `1-${count}` : "1"}
          hint={count > 1 ? "Several pages come as a .zip." : undefined}
          error={error}
          onChange={(e) => {
            setRange(e.target.value);
            setError("");
          }}
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" loading={busy}>Export</Button>
        </div>
      </form>
    </dialog>
  );
}
