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
fn deep_environments() {
    deep("\\begin{itemize}\\item ", "\\end{itemize}");
    deep("\\begin{enumerate}\\item ", "\\end{enumerate}");
    deep("\\begin{quote}", "\\end{quote}");
    deep("\\begin{center}", "\\end{center}");
    deep("\\begin{figure}", "\\end{figure}");
    deep("\\begin{minipage}{1cm}", "\\end{minipage}");
    deep("\\begin{proof}", "\\end{proof}");
    deep("\\begin{unknown}", "\\end{unknown}");
}

#[test]
fn deep_tables() {
    deep("\\begin{tabular}{c}", "\\end{tabular}");
    deep("\\begin{tabular}{c}\\multicolumn{1}{c}{", "}\\end{tabular}");
    deep("\\begin{tabular}{", "}\\end{tabular}");
    deep("\\begin{tabular}{*{3}{", "}}\\end{tabular}");
}

#[test]
fn deep_math() {
    for (open, close) in [
        ("{", "}"),
        ("^{", "}"),
        ("\\frac{1}{", "}"),
        ("\\sqrt{", "}"),
        ("\\left(", "\\right)"),
        ("\\text{$", "$}"),
        ("\\begin{matrix}", "\\end{matrix}"),
        ("\\mathbf{", "}"),
        ("\\hat ", ""),
    ] {
        deep(&format!("${open}"), &format!("{close}$"));
        for n in [100, DEEP] {
            let _ = run(&format!("${}x{}$", open.repeat(n), close.repeat(n)));
            let _ = run(&format!("\\begin{{align}}{}x{}\\end{{align}}", open.repeat(n), close.repeat(n)));
        }
    }
}

#[test]
fn deep_conditionals() {
    deep("\\iftrue ", "\\fi ");
    deep("\\iffalse ", "\\fi ");
    deep("\\ifx\\a\\b\\else ", "\\fi ");
}

#[test]
fn deep_algorithms() {
    for n in [100, DEEP] {
        let _ =
            run(&format!("\\begin{{algorithmic}}{}\\State x{}\\end{{algorithmic}}", "\\If{x}".repeat(n), "\\EndIf".repeat(n)));
    }
}

#[test]
fn deep_bibliography() {
    let nested = format!("{}x{}", "{".repeat(DEEP), "}".repeat(DEEP));
    let bib = format!("@article{{a, title = {{{nested}}}, author = {{{nested}}}}}");
    let tex = "\\documentclass{article}\\begin{document}\\cite{a}\\bibliography{b}\\end{document}";
    let _ = convert(vec![("main.tex".into(), tex.into()), ("b.bib".into(), bib.into_bytes())], Limits::default());
}

/// One that many papers share: only what is cited is kept, and a file that isn't used isn't counted.
#[test]
fn large_bibliographies() {
    let many: String =
        (0..80_000).map(|i| format!("@article{{k{i}, author = {{Jane Doe}}, title = {{Number {i}}}, journal = j}}\n")).collect();
    let bib = format!(
        "@string{{j = {{Journal}}}}@proceedings{{P, title = {{The Meeting}}, year = 2003}}\n{many}@inproceedings{{Last, crossref = {{p}}}}"
    );
    let run = |bib: String, limits| {
        let tex = "\\documentclass{article}\\begin{document}\\cite{K70000,Last,x}\\bibliography{b}\\end{document}";
        let unused = vec![b'x'; 2 * bib.len()];
        convert(vec![("main.tex".into(), tex.into()), ("b.bib".into(), bib.into_bytes()), ("c.bib".into(), unused)], limits)
    };
    let limits = Limits { bib_bytes: bib.len(), ..Limits::default() };
    assert!(bib.len() > limits.text_bytes);
    let c = run(bib.clone(), limits).unwrap();
    let kept = std::str::from_utf8(&c.files.iter().find(|f| f.0 == "references.bib").unwrap().1).unwrap();
    assert_eq!(kept.matches('@').count(), 2, "{kept}");
    assert!(["Number 70000", "Journal", "The Meeting", "2003"].iter().all(|s| kept.contains(s)), "{kept}");
    assert!(matches!(run(bib + " ", limits), Err(Error::Limit(l)) if l.contains("bibliographies")));

    // As LaTeX source it has no more room than other files.
    let files =
        vec![("main.tex".into(), b"\\documentclass{article}\\input{b.bib}".to_vec()), ("b.bib".into(), vec![b'x'; 5 << 20])];
    assert!(matches!(convert(files, limits), Err(Error::Limit(l)) if l.contains("source is too large")));

    // Hostile ones: each is read to its end, or until the time is up.
    let limits = Limits { time: Duration::from_secs(1), ..limits };
    let authors = format!("@a{{x,author={{{}Z}},{}", "ab".repeat(9900), "author={Z},".repeat(300_000));
    let nested = format!("@a{{x,title={}", "{".repeat(2_000_000));
    let tiny = (0..200_000).map(|i| format!("@a{{{i}}}")).collect();
    for bib in [authors, nested, tiny, "@a{x,title={".to_owned() + &"a and ".repeat(300_000), "@".repeat(2_000_000)] {
        let (t, start) = (Instant::now(), bib[..30].to_owned());
        // A panic would be the limit "could not be converted".
        assert!(!matches!(run(bib, limits), Err(Error::Limit(l)) if l.contains("could not")), "{start}");
        assert!(t.elapsed() < Duration::from_secs(10), "{start} {:?}", t.elapsed());
    }
}

#[test]
fn macros_that_never_end() {
    for body in [
        "\\def\\a{\\a}\\a",
        "\\def\\a{\\a\\a}\\a",
        "\\def\\a{x\\a}\\a",
        "\\def\\a#1{\\a{#1#1}}\\a{x}",
        "\\newcommand{\\a}{\\b}\\newcommand{\\b}{\\a}\\a",
        "$\\def\\a{\\a+}\\a$",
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
    let theorem = "\\newtheorem{t}{T}\\begin{restatable}{t}{again}";
    let restated = format!("{theorem}{}\\end{{restatable}}{}", "a ".repeat(50_000), "\\again*".repeat(5000));
    let paragraphs = format!("\\def\\c{{{}}}{}", "a\\par ".repeat(100), "\\c".repeat(19_600));
    for body in [listing, pages, acronym, title, restated, paragraphs] {
        let files = vec![
            ("main.tex".into(), format!("\\documentclass{{article}}\\begin{{document}}{body}\\end{{document}}").into_bytes()),
            ("big.txt".into(), vec![b'x'; 100_000]),
            ("p.pdf".into(), b"%PDF-1.4 1 0 obj <</Type /Pages /Count 500>> endobj %%EOF".to_vec()),
        ];
        assert!(matches!(convert(files, Limits::default()), Err(Error::Limit(_))), "{}", &body[..30]);
    }
}

/// A theorem that restates itself, and one inside the other.
#[test]
fn restated_theorems() {
    let open = |n: String| format!("\\begin{{restatable}}{{t}}{{{n}}}");
    let end = "\\end{restatable}";
    let own = format!("{}\\zza a{end}", open("zza".into()));
    let nested = format!("{}x{}", (0..3000).map(|i| open(letters(i))).collect::<String>(), end.repeat(3000));
    for body in [own, nested] {
        assert!(matches!(run(&format!("\\newtheorem{{t}}{{T}}{body}")), Ok(_) | Err(Error::Limit(_))));
    }
}

/// Rows never run together silently: too many cells are an error the user sees.
#[test]
fn tables_with_too_many_cells() {
    let body = format!("\\begin{{tabular}}{{c}}{}\\end{{tabular}}", "\\\\".repeat(1_000_000));
    assert!(matches!(run(&body), Err(Error::Limit(_))));
}

/// Work that grows with the square of the input, or doubles with each level, would not end in time.
#[test]
fn long_inputs_end() {
    let labels: String =
        (0..30_000).map(|i| format!("\\section{{a}}\\label{{{}}}", char::from_u32(0x4e00 + i % 20_000).unwrap())).collect();
    let places: String = (0..30_000).map(|i| format!("\\author{{a}}\\address[{i}]{{b}}")).collect();
    let nested = format!("{}a\\footnote{{b\n\nc}}{}", "\\emph{\\textbf{".repeat(22), "}}".repeat(22));
    let alike = |i: usize| (0..14).map(|b| if i >> b & 1 == 1 { '!' } else { '?' }).collect::<String>();
    let theorems: String =
        (0..1500).map(|i| format!("\\newtheorem{{a{0}}}{{{i}}}\\begin{{a{0}}}x\\end{{a{0}}}", alike(i))).collect();
    for body in ["a.".repeat(300_000), labels, places, nested, theorems] {
        let t = Instant::now();
        assert!(run(&body).is_ok(), "{}", &body[..30]);
        assert!(t.elapsed() < Duration::from_secs(20), "{}", &body[..30]);
    }
}

/// The same for tables, lists, formulas and `.bib` files.
#[test]
fn long_parts_end() {
    let table = |spec: &str, row: &str, n| format!("\\begin{{tabular}}{{{spec}}}{}\\end{{tabular}}", row.repeat(n));
    let fields: String = (0..60_000).map(|i| format!("f{i}={{a}},")).collect();
    let children: String = (0..5000).map(|i| format!("@a{{c{i},crossref={{p}}}}")).collect();
    let operators: String = (0..3000).map(|i| format!("\\DeclareMathOperator{{\\{}}}{{ab}}", letters(i))).collect();
    let bib = [
        format!("@a{{x,{fields}}}"),
        format!("@a{{x,{}}}", "author={A},editor={B},".repeat(50_000)),
        format!("@a{{p,title={{{}}}}}{children}", "a ".repeat(100_000)),
        format!("@a{{x,title={{{}}}}}", "$x$ ".repeat(50_000)),
        "@a{".repeat(100_000) + "=",
    ]
    .concat();
    for body in [
        table("*{200}{*{200}{*{200}{>{x}}}}", "a", 1),
        table("*{200}{l}", "a\\\\", 60_000),
        table("|l|", "\\hline a\\\\", 60_000),
        format!("\\begin{{longtable}}{{l}}{}\\end{{longtable}}", "\\cline{1-1}\\\\ a\\\\".repeat(40_000)),
        format!("\\begin{{figure}}{}\\end{{figure}}", "\\caption{a}".repeat(40_000)),
        format!("\\begin{{algorithmic}}{}\\end{{algorithmic}}", "\\Require a".repeat(40_000)),
        format!("\\begin{{enumerate}}[{}]\\item a\\end{{enumerate}}", "a".repeat(200_000)),
        format!("${}$", "\\bf x".repeat(100_000)),
        format!("$\\sum{}$", "\\nolimits\\limits".repeat(100_000)),
        format!("{operators}\\nocite{{*}}\\bibliography{{r}}"),
    ] {
        let t = Instant::now();
        let files = vec![
            ("main.tex".into(), format!("\\documentclass{{article}}\\begin{{document}}{body}\\end{{document}}").into_bytes()),
            ("r.bib".into(), bib.clone().into_bytes()),
        ];
        // Stopping at a limit is a good end too.
        assert!(!matches!(convert(files, Limits::default()), Err(Error::Limit(l)) if l.contains("too long")), "{}", &body[..30]);
        assert!(t.elapsed() < Duration::from_secs(20), "{} {:?}", &body[..30], t.elapsed());
    }
}

/// A command name for each number.
fn letters(i: usize) -> String {
    i.to_string().bytes().map(|b| char::from(b - b'0' + b'a')).chain(['z', 'z']).collect()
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
