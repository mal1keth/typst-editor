import { useEffect, useId, useRef, useState } from "react";
import { api, ApiError, type LatexImport } from "@/lib/api";
import { Notice, NoticeButton } from "@/components/ui/Notice";

interface Props {
  /** The first document, already imported. */
  converted: LatexImport;
  /** The upload it came from, sent again for each other document. */
  file: File;
  /** An import is running, here or on the page. */
  busy: boolean;
  setBusy: (busy: boolean) => void;
  /** Absent once the first document is deleted. */
  onOpen?: () => void;
  onImported: () => Promise<unknown>;
}

/** What a LaTeX import has to tell before the document opens, and the other documents in the upload. */
export function ConvertedNotice({ converted, file, busy, setBusy, onOpen, onImported }: Props) {
  const [results, setResults] = useState<Record<string, { done: boolean; text: string }>>({});
  const [progress, setProgress] = useState("");
  const status = useRef<HTMLParagraphElement>(null);
  const headId = useId();
  const othersId = useId();
  const { documents } = converted;
  const report = onOpen ? converted.report : [];
  const left = documents.filter((path) => !results[path]?.done);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);

  /** One after another: the server takes one import at a time from each user. */
  const importAll = async (paths: string[]) => {
    if (busy) return;
    setBusy(true);
    // The button that was pressed goes away.
    status.current?.focus();
    let count = 0;
    const failed: string[] = [];
    for (const [i, path] of paths.entries()) {
      setProgress(`Importing ${i + 1} of ${paths.length}…${paths.length > 1 ? " Keep this page open." : ""}`);
      let result;
      let refused = false;
      try {
        const { name, report } = await api.projects.importLatex(file, undefined, path);
        count += 1;
        const more = report.length ? " Its import-report.md lists what could not be converted, or was changed." : "";
        result = { done: true, text: `Imported as “${name}”.${more}` };
      } catch (err) {
        failed.push(path);
        // Signed out, or at a limit: the others would be refused too.
        refused = err instanceof ApiError && [401, 403, 429].includes(err.status);
        const why = err instanceof ApiError && err.status < 500 ? err.message : "Try again.";
        result = { done: false, text: `Could not be imported. ${why}` };
      }
      setResults((all) => ({ ...all, [path]: result }));
      await onImported();
      // Nobody would see how the others went.
      if (refused || !mounted.current) break;
    }
    setProgress(`${count} of ${paths.length} imported.${failed.length ? ` Failed: ${failed.join(", ")}.` : ""}`);
    setBusy(false);
  };

  return (
    // Takes the focus rather than being announced, since the list can be long.
    <Notice
      tone={report.length ? "warning" : "success"}
      className="mt-3 break-words"
      role="group"
      aria-live="off"
      aria-labelledby={headId}
    >
      <p id={headId}>
        “{converted.name}” was {onOpen ? "imported" : "deleted"}.
        {report.length > 0 &&
          " These parts could not be converted, or were changed. The list is also in the document’s files, as import-report.md."}
      </p>
      {onOpen && (
        <NoticeButton autoFocus onClick={onOpen}>
          Open document
        </NoticeButton>
      )}
      {report.length > 0 && (
        <ul tabIndex={0} aria-labelledby={headId} className="mt-2 max-h-60 list-disc space-y-1 overflow-y-auto pl-4">
          {report.map((line) => (
            <li key={line}>{line.split("`").map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}</li>
          ))}
        </ul>
      )}
      {documents.length > 0 && (
        <>
          <p className="mt-3">
            <span id={othersId}>
              {documents.length === 1
                ? "The file holds another document."
                : `The file holds ${documents.length} other documents.`}
            </span>{" "}
            {left.length > 1 && (
              <NoticeButton aria-disabled={busy} onClick={() => void importAll(left)}>
                Import all
              </NoticeButton>
            )}
          </p>
          <p ref={status} role="status" tabIndex={-1} className="outline-none">
            {progress}
          </p>
          <ul tabIndex={0} aria-labelledby={othersId} className="mt-2 max-h-60 list-disc space-y-1 overflow-y-auto pl-4">
            {documents.map((path) => (
              <li key={path}>
                <code>{path}</code> {results[path]?.text}{" "}
                {!results[path]?.done && (
                  <NoticeButton
                    aria-label={`Import this one too: ${path}`}
                    aria-disabled={busy}
                    onClick={() => void importAll([path])}
                  >
                    Import this one too
                  </NoticeButton>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </Notice>
  );
}
