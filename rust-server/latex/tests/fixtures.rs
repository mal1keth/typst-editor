//! Each folder in `fixtures` holds a small LaTeX project written for this test and the Typst
//! project it becomes. `UPDATE=1 cargo test` rewrites the expected files; read the diff.
//! CI also compiles the expected projects with the Typst the server uses.

use std::fs;
use std::path::{Path, PathBuf};

fn walk(dir: &Path, base: &Path, out: &mut Vec<(String, Vec<u8>)>) {
    for e in fs::read_dir(dir).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            walk(&p, base, out);
        } else {
            out.push((p.strip_prefix(base).unwrap().to_str().unwrap().to_owned(), fs::read(&p).unwrap()));
        }
    }
    out.sort();
}

#[test]
fn fixtures() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let update = std::env::var_os("UPDATE").is_some();
    let mut wrong = Vec::new();
    for e in fs::read_dir(&root).unwrap() {
        let dir = e.unwrap().path();
        let name = dir.file_name().unwrap().to_str().unwrap().to_owned();
        let mut input = Vec::new();
        walk(&dir.join("input"), &dir.join("input"), &mut input);
        let got = latex_import::convert(input, latex_import::Limits::default()).unwrap_or_else(|e| panic!("{name}: {e}"));
        let expected = dir.join("expected");
        if update {
            let _ = fs::remove_dir_all(&expected);
            for (path, data) in &got.files {
                let p = expected.join(path);
                fs::create_dir_all(p.parent().unwrap()).unwrap();
                fs::write(p, data).unwrap();
            }
            continue;
        }
        let mut want = Vec::new();
        walk(&expected, &expected, &mut want);
        let mut files = got.files;
        files.sort();
        assert_eq!(
            files.iter().map(|f| &f.0).collect::<Vec<_>>(),
            want.iter().map(|f| &f.0).collect::<Vec<_>>(),
            "{name}: files"
        );
        for (a, b) in files.iter().zip(&want) {
            if a.1 != b.1 {
                let (x, y) = (String::from_utf8_lossy(&a.1).into_owned(), String::from_utf8_lossy(&b.1).into_owned());
                let line = x.lines().zip(y.lines()).position(|(p, q)| p != q).unwrap_or(0);
                wrong.push(format!(
                    "{name}/{}, line {}:\n  now      {:?}\n  expected {:?}",
                    a.0,
                    line + 1,
                    x.lines().nth(line),
                    y.lines().nth(line)
                ));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
