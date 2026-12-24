/** Has the browser save `url` as `filename` ("" lets the server name it). */
export function downloadUrl(url: string, filename: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  downloadUrl(url, filename);
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Saves `text` as a download named `<stem>-<suffix><ext>` after the file's name. */
export function downloadText(filePath: string, text: string, suffix: string): void {
  const base = filePath.split("/").pop() || "file";
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  downloadBlob(new Blob([text], { type: "text/plain" }), `${stem}-${suffix}${ext}`);
}
