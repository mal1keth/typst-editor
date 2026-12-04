/** Longest slug kept before ".pdf" is added. */
const MAX_SLUG_LENGTH = 80;

/**
 * Download name for a document's PDF: the name in lowercase ASCII with
 * hyphens, at most 80 characters before ".pdf", e.g. "GST tax invoice" →
 * "gst-tax-invoice.pdf"; "document.pdf" when nothing usable is left.
 */
export function pdfFileName(name: string): string {
  const slug = name
    .replace(/\u00df/g, "ss") // German sharp s (ß)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // combining marks left by NFKD
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/^-+|-+$/g, "");
  return `${slug || "document"}.pdf`;
}
