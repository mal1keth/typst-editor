//! Seeding templates from TEMPLATES_DIR (lib/templates.ts:146-301).

use std::fs;
use std::path::Path;

use rusqlite::{params, TransactionBehavior};
use serde_json::Value;

use super::{is_valid_template_slug, resolve_template_owner_id, TEMPLATE_CATEGORIES};
use crate::error::AppError;
use crate::security::paths::assert_safe_relative_path;
use crate::state::AppState;

const MANIFEST_FILE: &str = "template.json";
const DEFAULT_MAIN_FILE: &str = "main.typ";

#[derive(Debug, Clone, Default)]
pub struct SeedReport {
    pub created: Vec<String>,
    pub skipped: Vec<String>,
    pub invalid: Vec<String>,
}

/// The contents of `templates/<slug>/template.json`.
#[derive(Debug, Clone, PartialEq)]
pub struct Manifest {
    pub name: String,
    pub category: String,
    pub description: String,
    pub order: i64,
    pub main_file: Option<String>,
    pub updated: String,
}

fn valid_updated(s: &str) -> bool {
    let b = s.as_bytes();
    // D-433: the month must be 01-12 (Node accepts 00-99).
    b.len() == 7
        && b[4] == b'-'
        && b.iter().enumerate().all(|(i, c)| i == 4 || c.is_ascii_digit())
        && (1..=12).contains(&((b[5] - b'0') * 10 + (b[6] - b'0')))
}

fn parse_manifest(raw: &Value) -> Result<Manifest, String> {
    let Some(obj) = raw.as_object() else {
        return Err(format!("{MANIFEST_FILE}: Invalid input: expected object"));
    };
    let mut problems: Vec<String> = Vec::new();
    let string_field = |key: &str, problems: &mut Vec<String>| -> Option<String> {
        match obj.get(key) {
            Some(Value::String(s)) => Some(s.clone()),
            _ => {
                problems.push(format!("{key}: expected string"));
                None
            }
        }
    };
    let name = string_field("name", &mut problems);
    if name.as_deref() == Some("") {
        problems.push("name: must not be empty".to_string());
    }
    let category = string_field("category", &mut problems);
    if let Some(c) = &category {
        if !TEMPLATE_CATEGORIES.contains(&c.as_str()) {
            problems.push("category: Invalid option".to_string());
        }
    }
    let description = string_field("description", &mut problems);
    let order = match obj.get("order") {
        Some(Value::Number(n)) => match n.as_i64() {
            Some(i) => Some(i),
            None => match n.as_f64() {
                Some(f) if f.is_finite() && f.fract() == 0.0 => Some(f as i64),
                _ => {
                    problems.push("order: expected int".to_string());
                    None
                }
            },
        },
        _ => {
            problems.push("order: expected number".to_string());
            None
        }
    };
    let main_file = match obj.get("mainFile") {
        None => None,
        Some(Value::String(s)) => {
            if assert_safe_relative_path(s).is_err() {
                problems.push("mainFile: mainFile must be a safe relative path".to_string());
            }
            Some(s.clone())
        }
        Some(_) => {
            problems.push("mainFile: expected string".to_string());
            None
        }
    };
    let updated = string_field("updated", &mut problems);
    if let Some(u) = &updated {
        if !valid_updated(u) {
            problems.push("updated: updated must be YYYY-MM".to_string());
        }
    }
    if !problems.is_empty() {
        return Err(problems.join("; "));
    }
    Ok(Manifest {
        name: name.unwrap(),
        category: category.unwrap(),
        description: description.unwrap(),
        order: order.unwrap(),
        main_file,
        updated: updated.unwrap(),
    })
}

/// Reads and validates `<dir>/template.json`. Errors are the message Node logs.
pub fn read_manifest(dir: &Path) -> Result<Manifest, String> {
    let path = dir.join(MANIFEST_FILE);
    if !path.exists() {
        return Err(format!("missing {MANIFEST_FILE}"));
    }
    let text = fs::read(&path).map(|b| String::from_utf8_lossy(&b).into_owned());
    let raw: Value = text
        .map_err(|e| e.to_string())
        .and_then(|t| serde_json::from_str(&t).map_err(|e| e.to_string()))
        .map_err(|e| format!("{MANIFEST_FILE} is not valid JSON ({e})"))?;
    parse_manifest(&raw)
}

/// Regular files and directories of a template as project-relative paths (files, dirs). Skips
/// dotfiles, symlinks and the root template.json.
pub fn collect_template_entries(dir: &Path) -> std::io::Result<(Vec<String>, Vec<String>)> {
    fn walk(dir: &Path, prefix: &str, files: &mut Vec<String>, dirs: &mut Vec<String>) -> std::io::Result<()> {
        let mut names: Vec<String> = fs::read_dir(dir)?
            .map(|e| e.map(|e| e.file_name().to_string_lossy().into_owned()))
            .collect::<std::io::Result<_>>()?;
        names.sort();
        for name in names {
            if name.starts_with('.') || (prefix.is_empty() && name == MANIFEST_FILE) {
                continue;
            }
            let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            let meta = fs::symlink_metadata(dir.join(&name))?;
            if meta.is_dir() {
                dirs.push(rel.clone());
                walk(&dir.join(&name), &rel, files, dirs)?;
            } else if meta.is_file() {
                files.push(rel);
            }
        }
        Ok(())
    }
    let (mut files, mut dirs) = (Vec::new(), Vec::new());
    walk(dir, "", &mut files, &mut dirs)?;
    Ok((files, dirs))
}

/// Creates one template project from its directory. Returns its id; cleans up on failure.
fn create_template_project(
    state: &AppState,
    slug: &str,
    template_dir: &Path,
    manifest: &Manifest,
    owner_id: &str,
) -> Result<String, String> {
    let main_file = manifest.main_file.clone().unwrap_or_else(|| DEFAULT_MAIN_FILE.to_string());
    let (files, dirs) = collect_template_entries(template_dir).map_err(|e| e.to_string())?;
    if !files.contains(&main_file) {
        return Err(format!("main file {main_file} not found"));
    }
    let project_id = nanoid::nanoid!();
    let storage = state.storage.clone();
    let result: Result<(), String> = (|| {
        storage.ensure_project_dir(&project_id).map_err(|e| e.to_string())?;
        for d in &dirs {
            storage.create_dir(&project_id, d).map_err(|e| e.to_string())?;
        }
        let mut file_rows = Vec::new();
        for path in &files {
            let content = fs::read(template_dir.join(path)).map_err(|e| e.to_string())?;
            storage.write_file(&project_id, path, &content).map_err(|e| e.to_string())?;
            file_rows.push((path.clone(), false, content.len() as i64));
        }
        for d in &dirs {
            file_rows.push((d.clone(), true, 0));
        }
        let pid = project_id.clone();
        state
            .db
            .call_blocking(|conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                tx.execute(
                    "INSERT INTO projects (id, name, owner_id, main_file, is_template, template_slug, \
                     template_category, template_description, template_order, template_updated) \
                     VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        pid, manifest.name, owner_id, main_file, slug, manifest.category,
                        manifest.description, manifest.order, manifest.updated
                    ],
                )?;
                for (path, is_dir, size) in &file_rows {
                    tx.execute(
                        "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) \
                         VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![nanoid::nanoid!(), pid, path, is_dir, size],
                    )?;
                }
                tx.commit()?;
                Ok::<(), AppError>(())
            })
            .map_err(|e| e.to_string())
    })();
    match result {
        Ok(()) => Ok(project_id),
        Err(e) => {
            let _ = storage.delete_project_dir(&project_id);
            Err(e)
        }
    }
}

pub async fn seed_templates(state: &AppState) -> Result<SeedReport, AppError> {
    seed_from_dir(state, &state.config.templates_dir.clone()).await
}

/// Creates a template project for each `<dir>/<slug>/` not yet in the database. Never modifies an
/// existing slug. Problems are logged and reported in `invalid`.
pub async fn seed_from_dir(state: &AppState, dir: &Path) -> Result<SeedReport, AppError> {
    let mut report = SeedReport::default();
    // D-433: stat, not lstat: a symlinked or bind-mounted templates directory is used.
    let is_dir = fs::metadata(dir).map(|m| m.is_dir()).unwrap_or(false);
    if !is_dir {
        tracing::warn!("Templates: directory {} not found; no templates seeded", dir.display());
        report.invalid.push(dir.to_string_lossy().into_owned());
        return Ok(report);
    }

    // D-433: an unreadable entry is logged and skipped; a root that cannot be listed is still an error.
    let mut names: Vec<String> = Vec::new();
    for entry in fs::read_dir(dir)? {
        match entry {
            Ok(e) => names.push(e.file_name().to_string_lossy().into_owned()),
            Err(e) => tracing::warn!("Templates: skipping an unreadable entry of {}: {e}", dir.display()),
        }
    }
    names.sort();

    Ok(seed_entries(state, dir, names).await)
}

/// Seeds each named entry of `dir`; an entry that fails is logged and reported in `invalid`,
/// and the others are still seeded (D-433).
async fn seed_entries(state: &AppState, dir: &Path, names: Vec<String>) -> SeedReport {
    let mut report = SeedReport::default();
    let mut owner_id: Option<String> = None;
    for slug in names {
        if slug.starts_with('_') || slug.starts_with('.') {
            continue;
        }
        let template_dir = dir.join(&slug);
        match fs::symlink_metadata(&template_dir) {
            Ok(m) if m.is_dir() => {}
            Ok(_) => continue,
            Err(e) => {
                tracing::warn!("Templates: skipping {slug}: {e}");
                report.invalid.push(slug);
                continue;
            }
        }
        if !is_valid_template_slug(&slug) {
            tracing::warn!("Templates: skipping {slug}: not a valid template slug");
            report.invalid.push(slug);
            continue;
        }
        let s = slug.clone();
        let exists = match state
            .db
            .call(move |c| {
                Ok(c.query_row("SELECT 1 FROM projects WHERE template_slug = ?1 LIMIT 1", [&s], |_| Ok(()))
                    .map(|_| true)
                    .or_else(|e| match e {
                        rusqlite::Error::QueryReturnedNoRows => Ok(false),
                        e => Err(e),
                    })?)
            })
            .await
        {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!("Templates: skipping {slug}: {e}");
                report.invalid.push(slug);
                continue;
            }
        };
        if exists {
            report.skipped.push(slug);
            continue;
        }
        let manifest = match read_manifest(&template_dir) {
            Ok(m) => m,
            Err(msg) => {
                tracing::warn!("Templates: skipping {slug}: {msg}");
                report.invalid.push(slug);
                continue;
            }
        };
        let created: Result<String, String> = async {
            if owner_id.is_none() {
                owner_id = Some(resolve_template_owner_id(state).await.map_err(|e| e.to_string())?);
            }
            let owner = owner_id.clone().unwrap();
            let st = state.clone();
            let (sl, td, mf) = (slug.clone(), template_dir.clone(), manifest.clone());
            tokio::task::spawn_blocking(move || create_template_project(&st, &sl, &td, &mf, &owner))
                .await
                .map_err(|e| e.to_string())?
        }
        .await;
        match created {
            Ok(project_id) => {
                state.thumbnails.register_template_project(&project_id, &slug);
                state.thumbnails.schedule(&slug, std::time::Duration::ZERO);
                report.created.push(slug);
            }
            Err(msg) => {
                tracing::warn!("Templates: skipping {slug}: {msg}");
                report.invalid.push(slug);
            }
        }
    }
    report
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_state;
    use super::*;

    const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/templates");

    fn sorted(v: &[String]) -> Vec<String> {
        let mut v = v.to_vec();
        v.sort();
        v
    }

    #[tokio::test]
    async fn reports_created_skipped_invalid() {
        let data = tempfile::tempdir().unwrap();
        let state = test_state(data.path());
        let fixtures = Path::new(FIXTURES);

        let first = seed_from_dir(&state, fixtures).await.unwrap();
        assert_eq!(sorted(&first.created), ["alpha-doc", "beta-doc"]);
        assert!(first.skipped.is_empty());
        assert_eq!(
            sorted(&first.invalid),
            ["Bad_Slug", "bad-json", "broken-manifest", "legal", "no-main"]
        );

        let second = seed_from_dir(&state, fixtures).await.unwrap();
        assert!(second.created.is_empty());
        assert_eq!(sorted(&second.skipped), ["alpha-doc", "beta-doc"]);

        // The seeded project: manifest columns, files and directories, no template.json.
        let alpha = crate::templates::find_template(&state.db, "alpha-doc").await.unwrap().unwrap();
        assert_eq!(alpha.name, "Alpha document");
        assert_eq!(alpha.template_category.as_deref(), Some("accounting"));
        assert_eq!(alpha.template_order, Some(2));
        assert_eq!(alpha.template_updated.as_deref(), Some("2026-12"));
        assert_eq!(state.storage.read_text(&alpha.id, "template.json").unwrap(), None);
        assert_eq!(state.storage.read_text(&alpha.id, "lib.typ").unwrap().unwrap(), "#let greet = \"hi\"\n");
        let paths: Vec<(String, bool)> = {
            let id = alpha.id.clone();
            state
                .db
                .call(move |c| {
                    let mut s = c.prepare("SELECT path, is_directory FROM project_files WHERE project_id = ?1 ORDER BY path")?;
                    let r = s.query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))?;
                    Ok(r.collect::<rusqlite::Result<_>>()?)
                })
                .await
                .unwrap()
        };
        assert_eq!(
            paths,
            [
                ("images".to_string(), true),
                ("images/logo.png".to_string(), false),
                ("lib.typ".to_string(), false),
                ("main.typ".to_string(), false)
            ]
        );
        let beta = crate::templates::find_template(&state.db, "beta-doc").await.unwrap().unwrap();
        assert_eq!(beta.main_file, "doc.typ");
        assert_eq!(crate::templates::list_templates(&state.db).await.unwrap().len(), 2);

        // Copy: a plain project, same files.
        let copy = crate::templates::copy_template(&state, "alpha-doc", &alpha.owner_id).await.unwrap();
        assert!(!copy.is_template);
        assert_eq!(copy.copied_from_template.as_deref(), Some("alpha-doc"));
        assert_eq!(state.storage.read_text(&copy.id, "lib.typ").unwrap().unwrap(), "#let greet = \"hi\"\n");
        assert!(matches!(
            crate::templates::copy_template(&state, "nope", &alpha.owner_id).await,
            Err(crate::templates::CopyError::NotFound)
        ));

        // A missing directory reports itself.
        let missing = data.path().join("missing");
        let r = seed_from_dir(&state, &missing).await.unwrap();
        assert_eq!(r.invalid, [missing.to_string_lossy().into_owned()]);
        assert!(r.created.is_empty() && r.skipped.is_empty());
    }

    #[tokio::test]
    async fn invalid_manifests_and_missing_manifest() {
        let data = tempfile::tempdir().unwrap();
        let state = test_state(data.path());
        let tpl = tempfile::tempdir().unwrap();
        let mk = |slug: &str, manifest: Option<&str>| {
            let d = tpl.path().join(slug);
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("main.typ"), "x").unwrap();
            if let Some(m) = manifest {
                fs::write(d.join("template.json"), m).unwrap();
            }
        };
        let ok = |extra: &str| {
            format!(r#"{{"name":"N","category":"legal","description":"d","order":1,"updated":"2026-01"{extra}}}"#)
        };
        mk("no-manifest", None);
        mk("bad-order", Some(r#"{"name":"N","category":"legal","description":"d","order":1.5,"updated":"2026-01"}"#));
        mk("bad-updated", Some(&ok("").replace("2026-01", "2026-1")));
        mk("unsafe-main", Some(&ok(r#","mainFile":"../x""#)));
        mk("month-00", Some(&ok("").replace("2026-01", "2026-00")));
        mk("month-13", Some(&ok("").replace("2026-01", "2026-13")));
        mk("good", Some(&ok("")));
        let r = seed_from_dir(&state, tpl.path()).await.unwrap();
        assert_eq!(r.created, ["good"]);
        assert_eq!(sorted(&r.invalid), ["bad-order", "bad-updated", "month-00", "month-13", "no-manifest", "unsafe-main"]);
        assert_eq!(read_manifest(&tpl.path().join("no-manifest")), Err("missing template.json".to_string()));
    }

    #[test]
    fn updated_month_is_01_to_12() {
        for ok in ["2026-01", "2026-09", "2026-12"] {
            assert!(valid_updated(ok), "{ok}");
        }
        for bad in ["2026-00", "2026-13", "2026-99", "2026-1", "2026/12", "20a6-01", ""] {
            assert!(!valid_updated(bad), "{bad}");
        }
    }

    fn good_template_dir() -> tempfile::TempDir {
        let tpl = tempfile::tempdir().unwrap();
        fs::create_dir_all(tpl.path().join("good")).unwrap();
        fs::write(tpl.path().join("good/main.typ"), "x").unwrap();
        fs::write(
            tpl.path().join("good/template.json"),
            r#"{"name":"N","category":"legal","description":"d","order":1,"updated":"2026-01"}"#,
        )
        .unwrap();
        tpl
    }

    #[tokio::test]
    async fn a_symlinked_templates_dir_is_used() {
        let data = tempfile::tempdir().unwrap();
        let state = test_state(data.path());
        let tpl = good_template_dir();
        let link = data.path().join("link");
        std::os::unix::fs::symlink(tpl.path(), &link).unwrap();
        assert_eq!(seed_from_dir(&state, &link).await.unwrap().created, ["good"]);
    }

    #[tokio::test]
    async fn one_bad_entry_does_not_stop_the_rest() {
        let data = tempfile::tempdir().unwrap();
        let state = test_state(data.path());
        let tpl = good_template_dir();
        let r = seed_entries(&state, tpl.path(), vec!["ghost".into(), "good".into()]).await;
        assert_eq!(r.invalid, ["ghost"]);
        assert_eq!(r.created, ["good"]);
    }
}
