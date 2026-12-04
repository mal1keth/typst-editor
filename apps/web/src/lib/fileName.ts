/**
 * Download name for a document's PDF: the name in lowercase ASCII with
 * hyphens, e.g. "GST tax invoice" → "gst-tax-invoice.pdf"; "document.pdf"
 * when nothing usable is left.
 */
export function pdfFileName(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "document"}.pdf`;
}
