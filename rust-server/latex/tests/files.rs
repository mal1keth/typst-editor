//! The files of a LaTeX project as the files of the Typst project.

use latex_import::{convert, Converted, Limits};

const HEAD: &str = "\\documentclass{article}\n\\newtheorem{lemma}{Lemma}\\DeclareMathOperator{\\rank}{rk}\n\\begin{document}\n";

/// Converts `main.tex`, whose text is `body`, with the other files.
fn run(body: &str, more: &[(&str, &str)]) -> Converted {
    let mut files = vec![("main.tex".to_owned(), format!("{HEAD}{body}\n\\end{{document}}\n").into_bytes())];
    files.extend(more.iter().map(|(p, s)| ((*p).to_owned(), s.as_bytes().to_vec())));
    convert(files, Limits::default()).unwrap()
}

/// A file's text without the line that every one starts with.
fn file<'a>(c: &'a Converted, name: &str) -> &'a str {
    let (_, bytes) = c.files.iter().find(|f| f.0 == name).unwrap_or_else(|| panic!("no {name} in {:?}", names(c)));
    let text = std::str::from_utf8(bytes).unwrap();
    let text = text.split_once("template.typ\": *\n\n").map_or(text, |t| t.1);
    text.strip_prefix("#show: paper\n\n").unwrap_or(text).trim()
}

/// The document's own files: the main one first.
fn names(c: &Converted) -> Vec<&str> {
    let own = |n: &&str| n.ends_with(".typ") && *n != "template.typ";
    c.files.iter().map(|f| &f.0[..]).filter(own).collect()
}

#[test]
fn files_inside_files() {
    let c = run(
        "\\input{macros}\n\\input{sec/The Intro}\n\\include{sec/end}\n",
        &[
            ("macros.tex", "\\newcommand{\\word}{macro}\n"),
            ("sec/The Intro.tex", "\\section{Intro}\\label{i}\nA \\word{} and \\ref{e}. $\\rank$\n\\newcommand{\\late}{late one}\n\\input{sec/deep/part}\n"),
            ("sec/deep/part.tex", "\n\\begin{lemma}\\label{l}\\includegraphics{pic}\\end{lemma}"),
            ("sec/end.tex", "\\section{End}\\label{e}\nA \\late, \\ref{l} and \\ref{i}."),
            ("pic.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"9\" height=\"9\"></svg>"),
        ],
    );
    assert_eq!(names(&c), ["main.typ", "sec/The Intro.typ", "sec/deep/part.typ", "sec/end.typ"]);
    assert_eq!(file(&c, "main.typ"), "#include \"sec/The Intro.typ\"\n\n#include \"sec/end.typ\"");
    assert_eq!(file(&c, "sec/The Intro.typ"), "= Intro <i>\n\nA macro and @e[]. $rank$\n\n#include \"deep/part.typ\"");
    assert_eq!(file(&c, "sec/deep/part.typ"), "#lemma[#image(\"../../pic.svg\")] <l>");
    assert_eq!(file(&c, "sec/end.typ"), "= End <e>\n\nA late one, @l[] and @i[].");
    assert!(c.files.iter().any(|f| f.0 == "sec/deep/part.typ" && f.1.starts_with(b"#import \"../../template.typ\": *")));
    let template = file(&c, "template.typ");
    assert!(template.contains("#let rank = math.op(\"rk\")") && template.contains("#let lemma = theorem-like("), "{template}");
    assert!(c.notes.is_empty(), "{:?}", c.notes);
}

/// What starts or ends within a paragraph, a table, a formula or a figure stays there.
#[test]
fn files_that_stay_in_the_text() {
    let long = "word ".repeat(500);
    let more = [
        ("a.tex", "in a"),
        ("row.tex", "x & y \\\\"),
        ("long.tex", &long[..]),
        ("open.tex", "\\begin{quote}q"),
        ("m.tex", "x^2"),
        ("@a.tex", "A"),
        ("pic.tex", "\\includegraphics{p}\n\n"),
        ("p.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"9\" height=\"9\"></svg>"),
    ];
    for (body, want) in [
        ("One \\input{a}\n\nTwo", "One in a\n\nTwo"),
        ("\\input{a} goes on", "in a goes on"),
        ("$\\input{m}$", "$x^2$"),
        ("\\input{open}\\end{quote}", "#quote(block: true)[q]"),
        ("\\emph{\\input{a}}", "_in a_"),
        ("\\begin{proof}\\input{a}\\end{proof}", "#proof[in a]"),
        ("\\begin{quote}\\centering\\input{a}\\end{quote}", "#quote(block: true)[#align(center)[in a]]"),
        ("{\\begin{small}\\input{a}\\end{small}}", "in a"),
        ("\\begin{small}\\input{a}\\end{small}", "#include \"a.typ\""),
        ("\\input{@a}", "#include \"./@a.typ\""),
        ("\\input{pic}\\captionof{figure}{C}", "#figure(\n  image(\"p.svg\"),\n  caption: [C],\n)"),
        ("\\input{a}\n\n\\input{a}", "#include \"a.typ\"\n\n#include \"a.typ\""),
    ] {
        assert_eq!(file(&run(body, &more), "main.typ"), want, "{body}");
    }
    let table = run("\\begin{tabular}{ll}\\input{row}\\end{tabular}", &more);
    assert_eq!((names(&table), table.notes.len()), (vec!["main.typ"], 0));
    let c = run("\\begin{figure}\\input{long}\\caption{C}\\end{figure}", &more);
    assert_eq!(names(&c), ["main.typ"]);
    assert_eq!(
        c.notes.iter().map(|n| &n.text[..]).collect::<Vec<_>>(),
        ["`long.tex` is read where it can't be a file of its own, such as in a paragraph, a table or a figure, so its text stays there"]
    );
}

/// The files that come next start after the paragraph, though no blank line ends it.
#[test]
fn files_without_blank_lines() {
    let c = run("Before:\n\\input{a}\n\\input{b}\n\\section{S}", &[("a.tex", "\\section{A} a\n"), ("b.tex", "\\section{B} b\n")]);
    assert_eq!(file(&c, "main.typ"), "Before:\n\n#include \"a.typ\"\n\n#include \"b.typ\"\n\n= S");
}

/// One file read with two meanings of a macro has two texts.
#[test]
fn a_file_read_twice() {
    let c = run("\\def\\a{one}\n\n\\input{x}\n\n\\def\\a{two}\n\n\\input{x}", &[("x.tex", "\\section{X}\\label{x} \\a")]);
    assert_eq!(file(&c, "main.typ"), "#include \"x.typ\"\n\n= X\n\ntwo");
    assert_eq!(file(&c, "x.typ"), "= X <x>\n\none");
    // Itself, and another that reads it: no file includes itself.
    let c = run("\\input{y}", &[("y.tex", "\\section{Y}\n\n\\input{z}"), ("z.tex", "\\section{Z}\n\n\\input{y}")]);
    assert!(!file(&c, "y.typ").contains("#include \"y") && !file(&c, "z.typ").contains("#include \"z"));
}

#[test]
fn abstracts_and_appendices() {
    let more = [
        ("abs.tex", "\\begin{abstract}Short.\\end{abstract}\n"),
        ("only.tex", "Short."),
        ("app.tex", "\\appendix\n\\section{A}"),
        ("mid.tex", "\\section{M}\n\\appendix\n\\section{A}"),
        ("b.tex", "\\section{B}"),
        ("refs.tex", "\\bibliography{r}"),
    ];
    for (body, path) in [("\\input{abs}", "abs"), ("\\begin{abstract}\\input{only}\\end{abstract}", "only")] {
        let c = run(body, &more);
        assert_eq!(file(&c, "main.typ"), format!("#show: paper.with(\n  abstract: [\n    #include \"{path}.typ\"\n  ],\n)"));
        assert_eq!(file(&c, &format!("{path}.typ")), "Short.");
    }
    // `#show: appendix` ends with its file.
    let c = run("\\input{app}\\input{b}", &more);
    assert_eq!(file(&c, "main.typ"), "#show: appendix\n\n#include \"app.typ\"\n\n#include \"b.typ\"");
    let c = run("\\input{mid}\\input{b}", &more);
    assert_eq!(file(&c, "main.typ"), "= M\n\n#show: appendix\n\n= A\n\n#include \"b.typ\"");
    let c = run("\\input{b}\\input{mid}", &more);
    assert_eq!(file(&c, "mid.typ"), "= M\n\n#show: appendix\n\n= A");
    // A `.bbl` alone goes where the document has its bibliography.
    let list = ("main.bbl", "\\begin{thebibliography}{1}\\bibitem{a} Work\\end{thebibliography}");
    let c = run("\\cite{a}\n\n\\input{refs}", &[more[5], list]);
    assert!(file(&c, "refs.typ").ends_with("#reference[Work] <a>"));
}

/// The template makes way for a file of that name.
#[test]
fn a_file_called_template() {
    let c = run("\\input{template}", &[("template.tex", "\\section{T}")]);
    let text = |n: &str| String::from_utf8(c.files.iter().find(|f| f.0 == n).unwrap().1.clone()).unwrap();
    assert_eq!(text("template.typ"), "#import \"template-2.typ\": *\n\n= T\n");
    assert!(text("template-2.typ").contains("#let paper("));
}
