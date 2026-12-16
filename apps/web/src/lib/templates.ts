import type { TemplateCategory, TemplateSummary } from "@/lib/api";

/** Gallery categories, in tab order, with their visible labels. */
export const TEMPLATE_CATEGORIES: readonly { key: TemplateCategory; label: string }[] = [
  { key: "accounting", label: "Accounting" },
  { key: "legal", label: "Legal" },
  { key: "internal", label: "Internal" },
  { key: "personal", label: "Personal" },
];

export function isTemplateCategory(value: string | undefined): value is TemplateCategory {
  return TEMPLATE_CATEGORIES.some((c) => c.key === value);
}

export function categoryLabel(category: TemplateCategory): string {
  return TEMPLATE_CATEGORIES.find((c) => c.key === category)?.label ?? category;
}

/** Templates grouped in tab order, keeping the server's order within a category. */
export function sortTemplates(templates: TemplateSummary[]): TemplateSummary[] {
  const rank = (t: TemplateSummary) =>
    TEMPLATE_CATEGORIES.findIndex((c) => c.key === t.category);
  return [...templates].sort((a, b) => rank(a) - rank(b) || a.order - b.order);
}

export const LEGAL_NOTE =
  "Template only. Not reviewed by a lawyer and not legal advice. Have a lawyer check it before you sign.";
export const ACCOUNTING_NOTE = "Check the GST fields with your accountant before issuing.";

/** The caution shown with a template, if its category has one. */
export function templateNote(category: TemplateCategory): string | null {
  if (category === "legal") return LEGAL_NOTE;
  if (category === "accounting") return ACCOUNTING_NOTE;
  return null;
}

/** "2026-12" → "December 2026" (en-IN, so always English); null if malformed. */
export function formatUpdated(updated: string): string | null {
  const match = /^(\d{4})-(\d{2})$/.exec(updated);
  if (!match) return null;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  return new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric" }).format(
    new Date(Number(match[1]), month - 1, 1),
  );
}
