/**
 * Normalises CRLF and lone CR line endings to "\n" (D-018). The editor's
 * document and the shared text always use "\n", so text loaded over HTTP is
 * normalised at the boundary.
 */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}
