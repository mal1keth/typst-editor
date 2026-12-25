import { useEffect, useState } from "react";
import { encodeFilePath } from "@/lib/api";
import { isImagePath, isPdfPath } from "@/lib/fileKinds";
import { Button, ButtonLink } from "@/components/ui/Button";

interface Props {
  path: string;
  projectId: string;
  shareToken?: string;
  templateSlug?: string;
  canDownload: boolean;
  onDownload: () => void;
}

/** The raw file's URL for an owner tab, a share link or a template. */
function rawUrl({ path, projectId, shareToken, templateSlug }: Props): string {
  const p = encodeFilePath(path);
  if (templateSlug) return `/api/templates/${encodeURIComponent(templateSlug)}/files/${p}`;
  if (shareToken) return `/api/shared/${encodeURIComponent(shareToken)}/files/${p}`;
  return `/api/projects/${projectId}/files/${p}`;
}

/** iPhones and iPads, which say they are Macs, claim to show PDFs inside a page, but show only the first page of one. */
function showsPdfs(): boolean {
  const { userAgent, maxTouchPoints, pdfViewerEnabled } = navigator;
  return pdfViewerEnabled !== false && !/iPhone|iPad|iPod/.test(userAgent) && !(/Macintosh/.test(userAgent) && maxTouchPoints > 1);
}

/**
 * A PDF in the browser's own viewer, which gives nothing in it the app's rights. The file always goes to the browser as a
 * PDF, whatever is in it. "Open" is also the way for browsers that can't show it here.
 */
function PdfView({ url, name, canDownload, onDownload }: { url: string; name: string } & Pick<Props, "canDownload" | "onDownload">) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    let made: string | undefined;
    void (async () => {
      try {
        const res = await fetch(url, { signal: abort.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const file = await res.blob();
        if (abort.signal.aborted) return;
        made = URL.createObjectURL(file.slice(0, file.size, "application/pdf"));
        setBlobUrl(made);
      } catch {
        if (!abort.signal.aborted) setFailed(true);
      }
    })();
    return () => {
      abort.abort();
      if (made) URL.revokeObjectURL(made);
    };
  }, [url, attempt]);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden rounded-card border border-hairline bg-surface">
      <div className="flex shrink-0 items-center gap-2 border-b border-hairline p-2 pl-4">
        <div className="min-w-0 flex-1 truncate font-medium text-ink">{name}</div>
        {blobUrl && (
          <ButtonLink href={blobUrl} target="_blank" rel="noopener">
            Open
          </ButtonLink>
        )}
        {canDownload && <Button onClick={onDownload}>Download</Button>}
      </div>
      {blobUrl && showsPdfs() ? (
        // Without Chrome's bar of small pages, and as wide as the pane.
        <iframe src={`${blobUrl}#navpanes=0&view=FitH`} title={name} className="min-h-0 w-full flex-1" />
      ) : (
        <div role="status" className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center text-[13px] text-subtle">
          {failed ? `${name} could not be loaded.` : blobUrl ? "This browser can't show a PDF here." : `Loading ${name}…`}
          {failed && (
            <Button
              onClick={() => {
                setFailed(false);
                setAttempt(attempt + 1);
              }}
            >
              Try again
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** Shown in the editor area for a binary file: an image, a PDF, or a name and a download button. */
export function BinaryFileView(props: Props) {
  const { path, canDownload, onDownload } = props;
  const name = path.split("/").pop() || path;
  if (isPdfPath(path)) return <PdfView url={rawUrl(props)} name={name} canDownload={canDownload} onDownload={onDownload} />;
  return (
    <div className="flex h-full w-full items-center justify-center overflow-auto rounded-card border border-hairline bg-surface p-4">
      {isImagePath(path) ? (
        <img
          src={rawUrl(props)}
          alt={name}
          className="max-h-full max-w-full object-contain"
          style={{ maxWidth: "100%", objectFit: "contain" }}
        />
      ) : (
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="font-medium text-ink">{name}</div>
          <div className="text-[13px] text-ink/60">This file can't be edited here.</div>
          {canDownload && (
            <Button variant="secondary" onClick={onDownload}>
              Download
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
