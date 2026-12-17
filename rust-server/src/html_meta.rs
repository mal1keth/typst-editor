//! Titles and descriptions for the public gallery pages (lib/html-meta.ts), written into the
//! served index.html so shared links and search results read well.

use std::sync::OnceLock;

use regex::{NoExpand, Regex};

use crate::db::Db;
use crate::error::AppError;
use crate::templates::{find_template, is_valid_template_slug, TEMPLATE_CATEGORIES};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageMeta {
    pub title: String,
    pub description: String,
}

const SITE_NAME: &str = "Typst Editor";

const GALLERY_DESCRIPTION: &str = "GST invoices, NDAs, offer letters and policies for Indian businesses. Edit in your browser and download the PDF. No account needed.";

fn meta(title: String, description: &str) -> PageMeta {
    PageMeta { title, description: description.to_string() }
}

fn category_meta(category: &str) -> Option<PageMeta> {
    let (label, description) = match category {
        "accounting" => ("Accounting", "GST tax invoices, quotations, receipts and expense claims for Indian businesses. Edit in your browser and download the PDF. No account needed."),
        "legal" => ("Legal", "NDAs, consultancy agreements, offer letters, privacy policies and terms of use for Indian businesses. Edit in your browser and download the PDF. No account needed."),
        "internal" => ("Internal", "Employee handbooks, onboarding checklists, meeting minutes, SOPs and leave policies. Edit in your browser and download the PDF. No account needed."),
        "personal" => ("Personal", "Resumes, certificates, posters, invitations, menus, newsletters, slides and worksheets in colour. Edit in your browser and download the PDF. No account needed."),
        _ => return None,
    };
    Some(meta(format!("{label} templates · {SITE_NAME}"), description))
}

/// The page metadata for a gallery path: `/` and `/templates`, a category (`/templates/legal`)
/// or a visible template (`/templates/<slug>`). A trailing slash and any query string are
/// ignored. None for every other path, including hidden and unknown templates.
pub async fn meta_for_path(db: &Db, path: &str) -> Result<Option<PageMeta>, AppError> {
    let path = path.split(['?', '#']).next().unwrap_or("").trim_end_matches('/');
    if path.is_empty() || path == "/templates" {
        return Ok(Some(meta(format!("Business document templates for India · {SITE_NAME}"), GALLERY_DESCRIPTION)));
    }
    let Some(segment) = path.strip_prefix("/templates/") else { return Ok(None) };
    if segment.is_empty() || segment.contains('/') {
        return Ok(None);
    }
    if TEMPLATE_CATEGORIES.contains(&segment) {
        return Ok(category_meta(segment));
    }
    if !is_valid_template_slug(segment) {
        return Ok(None);
    }
    let Some(template) = find_template(db, segment).await? else { return Ok(None) };
    let description = match template.template_description.as_deref() {
        Some(d) if !d.is_empty() => d,
        _ => GALLERY_DESCRIPTION,
    };
    Ok(Some(meta(format!("{} template · {SITE_NAME}", template.name), description)))
}

fn escape_html(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn title_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?is)<title>.*?</title>").expect("title regex"))
}

fn description_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(?i)<meta\s+name=["']description["'][^>]*>"#).expect("description regex"))
}

fn head_end_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)</head>").expect("head regex"))
}

/// `html` with its `<title>` replaced and a `<meta name="description">` added (or replaced),
/// both HTML-escaped. Unchanged when it has no `<title>` or `</head>`.
pub fn inject_meta(html: &str, meta: &PageMeta) -> String {
    if !title_re().is_match(html) || !head_end_re().is_match(html) {
        return html.to_string();
    }
    let title = format!("<title>{}</title>", escape_html(&meta.title));
    let description = format!("<meta name=\"description\" content=\"{}\" />", escape_html(&meta.description));
    let with_title = title_re().replace(html, NoExpand(&title)).into_owned();
    if description_re().is_match(&with_title) {
        description_re().replace(&with_title, NoExpand(&description)).into_owned()
    } else {
        let tail = format!("  {description}\n  </head>");
        head_end_re().replace(&with_title, NoExpand(&tail)).into_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(title: &str, description: &str) -> PageMeta {
        PageMeta { title: title.into(), description: description.into() }
    }

    #[test]
    fn replaces_title_and_adds_description() {
        let html = "<html><head>\n    <title>Old</title>\n  </head></html>";
        let out = inject_meta(html, &m("T", "D"));
        assert_eq!(out, "<html><head>\n    <title>T</title>\n    <meta name=\"description\" content=\"D\" />\n  </head></html>");
    }

    #[test]
    fn replaces_existing_description() {
        let html = "<head><title>x</title><meta name='description' content='old'></head>";
        let out = inject_meta(html, &m("T", "D"));
        assert_eq!(out, "<head><title>T</title><meta name=\"description\" content=\"D\" /></head>");
    }

    #[test]
    fn escapes_and_does_not_expand_dollars() {
        let out = inject_meta("<title>x</title></head>", &m("A & <b> \"q\" $&", "$1"));
        assert!(out.contains("<title>A &amp; &lt;b&gt; &quot;q&quot; $&amp;</title>"));
        assert!(out.contains("content=\"$1\""));
    }

    #[test]
    fn unchanged_without_title_or_head() {
        assert_eq!(inject_meta("<head></head>", &m("T", "D")), "<head></head>");
        assert_eq!(inject_meta("<title>X</title>", &m("T", "D")), "<title>X</title>");
    }
}
