//! Converts a folder: `convert <input dir> <output dir>`. Prints one line of JSON about the result.
//! For trying the converter out; the server calls the library.

use std::path::Path;
use std::time::Instant;

fn walk(dir: &Path, base: &Path, out: &mut Vec<(String, Vec<u8>)>) {
    let Ok(list) = std::fs::read_dir(dir) else { return };
    for e in list.flatten() {
        let p = e.path();
        let Ok(kind) = e.file_type() else { continue };
        if kind.is_dir() {
            walk(&p, base, out);
        } else if kind.is_file() {
            if let (Ok(rel), Ok(data)) = (p.strip_prefix(base), std::fs::read(&p)) {
                out.push((rel.to_string_lossy().into_owned(), data));
            }
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (Some(input), Some(output)) = (args.get(1), args.get(2)) else {
        eprintln!("usage: convert <input dir> <output dir>");
        std::process::exit(2);
    };
    let mut files = Vec::new();
    walk(Path::new(input), Path::new(input), &mut files);
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let t = Instant::now();
    match latex_import::convert(files, latex_import::Limits::default()) {
        Ok(c) => {
            let ms = t.elapsed().as_millis();
            for (path, data) in &c.files {
                let p = Path::new(output).join(path);
                if let Some(d) = p.parent() {
                    std::fs::create_dir_all(d).expect("create the output folder");
                }
                std::fs::write(p, data).expect("write the output");
            }
            let mut kinds = std::collections::BTreeMap::new();
            for n in &c.notes {
                *kinds.entry(n.kind).or_insert(0) += n.count;
            }
            let kinds: Vec<String> = kinds.iter().map(|(k, n)| format!("\"{k}\":{n}")).collect();
            println!("{{\"ok\":true,\"main\":{:?},\"ms\":{ms},\"notes\":{{{}}}}}", c.files[0].0, kinds.join(","));
        }
        Err(e) => {
            println!("{{\"ok\":false,\"ms\":{},\"error\":{:?}}}", t.elapsed().as_millis(), e.to_string());
            std::process::exit(1);
        }
    }
}
