import {
  findTemplate,
  isValidTemplateSlug,
  TEMPLATE_CATEGORIES,
  type TemplateCategory,
} from "./templates.js";

/**
 * Titles and descriptions for the public gallery pages, written into the
 * served index.html so shared links and search results read well.
 */

export interface PageMeta {
  title: string;
  description: string;
}

const SITE_NAME = "Typst Editor";

const GALLERY_META: PageMeta = {
  title: `Business document templates for India · ${SITE_NAME}`,
  description:
    "GST invoices, NDAs, offer letters and policies for Indian businesses. Edit in your browser and download the PDF. No account needed.",
};

const CATEGORY_META: Record<TemplateCategory, PageMeta> = {
  accounting: {
    title: `Accounting templates · ${SITE_NAME}`,
    description:
      "GST tax invoices, quotations, receipts and expense claims for Indian businesses. Edit in your browser and download the PDF. No account needed.",
  },
  legal: {
    title: `Legal templates · ${SITE_NAME}`,
    description:
      "NDAs, consultancy agreements, offer letters, privacy policies and terms of use for Indian businesses. Edit in your browser and download the PDF. No account needed.",
  },
  internal: {
    title: `Internal templates · ${SITE_NAME}`,
    description:
      "Employee handbooks, onboarding checklists, meeting minutes, SOPs and leave policies. Edit in your browser and download the PDF. No account needed.",
  },
  personal: {
    title: `Personal templates · ${SITE_NAME}`,
    description:
      "Resumes, certificates, posters, invitations, menus, newsletters, slides and worksheets in colour. Edit in your browser and download the PDF. No account needed.",
  },
};

/**
 * The page metadata for a gallery path: `/` and `/templates`, a category
 * (`/templates/legal`) or a visible template (`/templates/<slug>`). A
 * trailing slash and any query string are ignored. Null for every other
 * path, including hidden and unknown templates.
 */
export async function metaForPath(pathname: string): Promise<PageMeta | null> {
  const path = pathname.split(/[?#]/, 1)[0]!.replace(/\/+$/, "");
  if (path === "" || path === "/templates") return GALLERY_META;

  const match = /^\/templates\/([^/]+)$/.exec(path);
  if (!match) return null;
  const segment = match[1]!;

  if ((TEMPLATE_CATEGORIES as readonly string[]).includes(segment)) {
    return CATEGORY_META[segment as TemplateCategory];
  }
  if (!isValidTemplateSlug(segment)) return null;
  const template = await findTemplate(segment);
  if (!template) return null;
  return {
    title: `${template.name} template · ${SITE_NAME}`,
    description: template.templateDescription || GALLERY_META.description,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const TITLE_RE = /<title>[\s\S]*?<\/title>/i;
const DESCRIPTION_RE = /<meta\s+name=["']description["'][^>]*>/i;
const HEAD_END_RE = /<\/head>/i;

/**
 * `html` with its `<title>` replaced and a `<meta name="description">` added
 * (or replaced), both HTML-escaped. Returns `html` unchanged when it has no
 * `<title>` or `</head>`.
 */
export function injectMeta(html: string, meta: PageMeta): string {
  if (!TITLE_RE.test(html) || !HEAD_END_RE.test(html)) return html;

  // Replacer functions, so "$&" and the like in a name are not expanded.
  const title = `<title>${escapeHtml(meta.title)}</title>`;
  const description = `<meta name="description" content="${escapeHtml(meta.description)}" />`;
  const withTitle = html.replace(TITLE_RE, () => title);
  return DESCRIPTION_RE.test(withTitle)
    ? withTitle.replace(DESCRIPTION_RE, () => description)
    : withTitle.replace(HEAD_END_RE, () => `  ${description}\n  </head>`);
}
