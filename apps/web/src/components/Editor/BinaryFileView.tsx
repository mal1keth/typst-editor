import { encodeFilePath } from "@/lib/api";
import { isImagePath } from "@/lib/fileKinds";
import { Button } from "@/components/ui/Button";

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

/** Shown in the editor area for a binary file: an image preview, or a name and a download button. */
export function BinaryFileView(props: Props) {
  const { path, canDownload, onDownload } = props;
  const name = path.split("/").pop() || path;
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
