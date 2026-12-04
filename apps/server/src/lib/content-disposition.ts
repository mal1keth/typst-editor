/**
 * Build a safe `Content-Disposition: attachment` header value for a file name.
 *
 * - `filename="..."`: ASCII fallback with control characters (incl. CR/LF),
 *   double quotes and backslashes removed and any other non-ASCII character
 *   replaced by "_".
 * - `filename*=UTF-8''...`: the exact name, RFC 5987 percent-encoded.
 */
export function contentDisposition(fileName: string): string {
  const ascii =
    fileName
      // eslint-disable-next-line no-control-regex -- stripping control characters is the point
      .replace(/[\x00-\x1f\x7f"\\]/g, "")
      .replace(/[^\x20-\x7e]/g, "_")
      .trim() || "download";

  // encodeURIComponent leaves ! ' ( ) * ~ unescaped; RFC 5987 attr-char
  // does not allow ' ( ) *, so encode those as well.
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase()
  );

  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
