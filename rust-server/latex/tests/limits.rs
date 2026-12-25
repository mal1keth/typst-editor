//! Hostile input: far past every limit it must give an answer, never a crash. A stack overflow
//! would end the server, so the nesting tests run on the real conversion thread (`convert` makes
//! its own), and `cargo test` builds them without optimisation, where frames are largest.

use std::time::{Duration, Instant};

use latex_import::{convert, Converted, Error, Limits};

const DEEP: usize = 5_000;

fn run(body: &str) -> Result<Converted, Error> {
    run_with(body, Limits::default())
}

fn run_with(body: &str, limits: Limits) -> Result<Converted, Error> {
    let tex = format!("\\documentclass{{article}}\n\\begin{{document}}\n{body}\n\\end{{document}}\n");
    convert(vec![("main.tex".into(), tex.into_bytes())], limits)
}

fn main_typ(c: &Converted) -> &str {
    std::str::from_utf8(&c.files.iter().find(|f| f.0 == "main.typ").unwrap().1).unwrap()
}

/// Nests `open`..`close` around `x`; any answer will do as long as there is one, and in time.
fn deep(open: &str, close: &str) {
    for n in [100, DEEP] {
        for close in [close, ""] {
            let t = Instant::now();
            let _ = run(&format!("{}x{}", open.repeat(n), close.repeat(n)));
            assert!(t.elapsed() < Duration::from_secs(60), "{open} took {:?}", t.elapsed());
        }
    }
}

#[test]
fn deep_groups() {
    deep("{", "}");
    deep("\\begingroup ", "\\endgroup ");
}

#[test]
fn deep_styles() {
    deep("\\emph{", "}");
    deep("\\footnote{", "}");
    deep("\\textcolor{red}{", "}");
    deep("\\parbox{3cm}{", "}");
}

#[test]
fn deep_arguments() {
    deep("\\section{", "}");
    deep("\\caption{", "}");
    deep("\\item[", "]");
    deep("\\cite[", "]{a}");
}

#[test]
fn deep_conditionals() {
    deep("\\iftrue ", "\\fi ");
    deep("\\iffalse ", "\\fi ");
    deep("\\ifx\\a\\b\\else ", "\\fi ");
}

#[test]
fn macros_that_never_end() {
    for body in [
        "\\def\\a{\\a}\\a",
        "\\def\\a{\\a\\a}\\a",
        "\\def\\a{x\\a}\\a",
        "\\def\\a#1{\\a{#1#1}}\\a{x}",
        "\\newcommand{\\a}{\\b}\\newcommand{\\b}{\\a}\\a",
        "\\newenvironment{e}{\\begin{e}}{\\end{e}}\\begin{e}\\end{e}",
    ] {
        assert!(matches!(run(body), Err(Error::Limit(_))), "{body}");
    }
}

#[test]
fn doubling_macros() {
    let mut s = String::from("\\def\\a{xxxxxxxxxx}");
    let names: Vec<String> = ('b'..='z').map(|c| format!("\\{c}{c}{c}")).collect();
    let mut last = "\\a".to_owned();
    for n in &names {
        s.push_str(&format!("\\def{n}{{{last}{last}{last}{last}}}"));
        last = n.clone();
    }
    assert!(matches!(run(&format!("{s}{last}")), Err(Error::Limit(_))));
}

/// A few lines of LaTeX that would copy something large for every use.
#[test]
fn copies_are_counted() {
    let listing = "\\lstinputlisting{big.txt}\n".repeat(200);
    let pages = format!("\\includepdf[pages={{{}1}}]{{p.pdf}}\n", "1-,".repeat(1000)).repeat(200);
    let acronym = format!("\\newacro{{k}}{{{}}}{}", "a~".repeat(50_000), "\\acl{k} ".repeat(100));
    let title = format!("\\section{{{}}}\\label{{s}} {}", "word ".repeat(100_000), "\\nameref{s} ".repeat(5000));
    for body in [listing, pages, acronym, title] {
        let files = vec![
            ("main.tex".into(), format!("\\documentclass{{article}}\\begin{{document}}{body}\\end{{document}}").into_bytes()),
            ("big.txt".into(), vec![b'x'; 100_000]),
            ("p.pdf".into(), b"%PDF-1.4 1 0 obj <</Type /Pages /Count 500>> endobj %%EOF".to_vec()),
        ];
        assert!(matches!(convert(files, Limits::default()), Err(Error::Limit(_))), "{}", &body[..30]);
    }
}

/// Work that grows with the square of the input, or doubles with each level, would not end in time.
#[test]
fn long_inputs_end() {
    let labels: String =
        (0..30_000).map(|i| format!("\\section{{a}}\\label{{{}}}", char::from_u32(0x4e00 + i % 20_000).unwrap())).collect();
    let places: String = (0..30_000).map(|i| format!("\\author{{a}}\\address[{i}]{{b}}")).collect();
    let nested = format!("{}a\\footnote{{b\n\nc}}{}", "\\emph{\\textbf{".repeat(22), "}}".repeat(22));
    for body in ["a.".repeat(300_000), labels, places, nested] {
        let t = Instant::now();
        assert!(run(&body).is_ok(), "{}", &body[..30]);
        assert!(t.elapsed() < Duration::from_secs(20), "{}", &body[..30]);
    }
}

#[test]
fn files_that_include_each_other() {
    let files = vec![
        ("main.tex".into(), b"\\documentclass{article}\\begin{document}\\input{a}\\end{document}".to_vec()),
        ("a.tex".into(), b"x\\input{b}".to_vec()),
        ("b.tex".into(), b"y\\input{a}".to_vec()),
    ];
    assert!(matches!(convert(files, Limits::default()), Ok(_) | Err(Error::Limit(_))));
}

#[test]
fn time_covers_every_step() {
    let limits = Limits { time: Duration::ZERO, ..Limits::default() };
    assert!(matches!(run_with("text", limits), Err(Error::Limit(_))));
}

#[test]
fn output_is_bounded() {
    let limits = Limits { output_bytes: 1000, ..Limits::default() };
    assert!(matches!(run_with(&"word ".repeat(1000), limits), Err(Error::Limit(_))));
}

#[test]
fn paths_stay_in_the_project() {
    let c = run("\\input{/etc/passwd}\\input{../../secret}\\includegraphics{../../../etc/hostname}\\includegraphics{/etc/hostname.png}\\lstinputlisting{/etc/passwd}").unwrap();
    for (path, _) in &c.files {
        assert!(!path.starts_with('/') && !path.split('/').any(|s| s == ".." || s == "." || s.is_empty()), "{path}");
    }
    assert_eq!(c.files.len(), 3, "{:?}", c.files.iter().map(|f| &f.0).collect::<Vec<_>>());
    let text = main_typ(&c);
    assert!(!text.contains("root:"), "{text}");
}

/// Text can't become code: what LaTeX writes as text stays text in Typst.
#[test]
fn text_is_not_code() {
    let c = run("\\#read(\"x\") \\$ 1 \\$ @a `x` \\texttt{\\#read(1)} \\verb|#read(2)| \\href{https://x.y/\")\\#read(3)}{z}")
        .unwrap();
    let t = main_typ(&c);
    for n in 1..=3 {
        assert!(!t.replace("\\#read", "").replace("`#read", "").contains(&format!("\n#read({n})")), "{t}");
    }
    assert!(t.contains("\\#read"), "{t}");
}

#[test]
fn no_document() {
    assert!(matches!(convert(vec![("a.txt".into(), b"hello".to_vec())], Limits::default()), Err(Error::NoDocument)));
}
