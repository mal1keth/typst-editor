//! The files of a LaTeX project as the files of the Typst project.

use latex_import::{convert, Converted, Limits};

/// A class whose page is not known, so that no document says how large it is.
const HEAD: &str = "\\documentclass{own}\n\\newtheorem{lemma}{Lemma}\\DeclareMathOperator{\\rank}{rk}\n\\begin{document}\n";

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
    let text = text.split_once("template.typ\": *\n").map_or(text, |t| t.1.trim_start());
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
    let table = run("\\begin{tabular}{ll}\\input{row}\\end{tabular}", &more[1..2]);
    assert_eq!((names(&table), table.notes.len()), (vec!["main.typ"], 0));
    let c = run("\\begin{figure}\\input{long}\\caption{C}\\end{figure}", &more[2..3]);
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

fn doc(body: &str) -> String {
    format!("\\documentclass{{own}}\\begin{{document}}{body}\\end{{document}}")
}

/// The report's lines about whole files.
fn about(c: &Converted) -> Vec<&str> {
    let kinds = ["document", "copy", "unread", "kept", "left out"];
    c.notes.iter().filter(|n| kinds.contains(&n.kind)).map(|n| &n.text[..]).collect()
}

const OTHERS: &str = "The upload has other documents, which are in this project too. \
    To see one, choose “Set as main file” from its menu in the file list: ";

/// Each document finds its files next to it, then from the top, and shares what comes out the same.
#[test]
fn documents_in_folders() {
    let c = run(
        "\\newcommand{\\who}{main}\\input{intro}\n\n\\input{both}\n\n\\input{differs}",
        &[
            ("intro.tex", "\\section{Top}\\label{s}"),
            ("both.tex", "\\section{Both}\nSection~\\ref{s}.\\begin{equation}x\\end{equation}"),
            ("differs.tex", "\\section{For} \\who{} $\\rank$"),
            ("S&P Copy/S&P_Main.tex", &doc("\\newcommand{\\who}{the copy}\\DeclareMathOperator{\\rank}{rank}\\input{the intro}\n\n\\input{both}\n\n\\input{differs}\n\n\\input{more}")),
            ("S&P Copy/the intro.tex", "\\section{Copy}\\label{s}"),
            ("S&P Copy/more.tex", "\\section{More}"),
        ],
    );
    assert_eq!(file(&c, "main.typ"), "#include \"intro.typ\"\n\n#include \"both.typ\"\n\n#include \"differs.typ\"");
    assert_eq!(file(&c, "both.typ"), "= Both\n\n@s.\n$ x $ <eq-both-1>");
    assert_eq!(
        file(&c, "S&P Copy/S&P_Main.typ"),
        "#include \"the intro.typ\"\n\n#include \"../both.typ\"\n\n#include \"../differs-S&P_Main.typ\"\n\n#include \"more.typ\""
    );
    // The template has the main document's `rank`.
    assert!(file(&c, "template.typ").contains("#let rank = math.op(\"rk\")"));
    assert_eq!(file(&c, "differs-S&P_Main.typ"), "#let rank = math.op(\"rank\")\n\n= For\n\nthe copy $rank$");
    let copies = "`S&P Copy/S&P_Main.typ` reads files of another document with a different result, and has its own copies: ";
    assert_eq!(about(&c), [format!("{OTHERS}`S&P Copy/S&P_Main.typ`"), format!("{copies}`differs-S&P_Main.typ`")]);
}

/// One template for all: a document tells `paper` where it differs from the main one.
#[test]
fn documents_with_their_own_numbers() {
    let ieee = "\\documentclass{IEEEtran}\\newtheorem{lemma}{Lemma}[section]\\begin{document}\\section{A}\\begin{lemma}L\\end{lemma}\\end{document}";
    let c = run("\\section{A}\\begin{lemma}L\\end{lemma}", &[("b.tex", ieee)]);
    assert_eq!(file(&c, "main.typ"), "= A\n\n#lemma[L]");
    let other = file(&c, "b.typ");
    assert!(other.starts_with("#let lemma = theorem-like(\"Lemma\", numbering: in-section)\n"), "{other}");
    assert!(other.contains("  section-numbering: \"I.A.1\",\n  restart: (figure.where(kind: \"theorem\"),),\n"), "{other}");
}

/// One bibliography for all, unless they disagree. A lone `.bbl` is for the documents with references.
#[test]
fn bibliographies_of_several_documents() {
    let bib = |title: &str| format!("@book{{a, title={{{title}}}}}\n@book{{b, title={{B}}}}\n@book{{c, title={{C}}}}");
    let cites = |key: &str, bib: &str| doc(&format!("\\cite{{{key}}}\\bibliography{{{bib}}}"));
    let (one, two, r, own) = (cites("b", "r"), cites("a", "own"), bib("A"), bib("Another"));
    let more = [("one.tex", &one[..]), ("v/two.tex", &two[..]), ("r.bib", &r[..]), ("v/own.bib", &own[..])];
    let c = run("\\cite{a}\\bibliography{r}", &more);
    let entries = |c: &Converted, name: &str| file(c, name).matches("title = ").count();
    assert_eq!((entries(&c, "references.bib"), entries(&c, "references-2.bib")), (2, 1));
    assert!(file(&c, "one.typ").contains("bibliography(\"references.bib\""));
    assert!(file(&c, "v/two.typ").contains("bibliography(\"../references-2.bib\""));

    let bbl = "\\begin{thebibliography}{1}\\bibitem{a} Work\\end{thebibliography}";
    let c = run("\\cite{a}\\bibliography{r}", &[("v/paper.tex", &two), ("s.tex", &doc("More.")), ("output.bbl", bbl)]);
    assert!(file(&c, "main.typ").ends_with("Work] <a>") && file(&c, "v/paper.typ").ends_with("Work] <a>"));
    assert_eq!(file(&c, "s.typ"), "More.");
}

/// What no document reads is converted as a part of the document next to it, and included nowhere.
#[test]
fn files_that_nothing_reads() {
    let c = run(
        "\\newcommand{\\R}{\\mathbb{R}}\\section{Main}\\label{s}\\section{M}\\label{m} \\ref{gone}",
        &[
            ("old/The Intro.tex", "\\section{Old}\\label{s} \\odd{x} $\\R$ \\ref{s} \\ref{m} \\ref{gone}\n\n\\input{old/part}"),
            ("old/part.tex", "\\section{Part}\\label{gone}"),
            ("old/macros.tex", "\\newcommand{\\x}{y}"),
            ("old/abstract.tex", "\\begin{abstract}Short.\\end{abstract}"),
            ("v/b.tex", &doc("\\newcommand{\\R}{real}B")),
            ("v/left.tex", "\\R"),
        ],
    );
    // A label that only such a file has is none of the document's.
    assert_eq!(file(&c, "main.typ"), "= Main <s>\n\n= M <m>\n\n#unconverted(\"gone?\")");
    assert_eq!(
        file(&c, "old/The Intro.typ"),
        "= Old <s>\n\n#unconverted(\"\\\\odd\")x $RR$ @s[] @m[] @gone[]\n\n#include \"part.typ\""
    );
    assert_eq!((file(&c, "old/abstract.typ"), file(&c, "v/left.typ")), ("Short.", "real"));
    assert_eq!(file(&c, "old/macros.tex"), "\\newcommand{\\x}{y}");
    let files = "`old/The Intro.typ`, `old/abstract.typ`, `v/left.typ`";
    assert_eq!(
        about(&c),
        [
            format!("{OTHERS}`v/b.typ`"),
            format!("No document reads these files, so they are converted but not included anywhere: {files}"),
            "Nothing in them is text, so these files are kept in LaTeX: `old/macros.tex`".to_owned(),
        ]
    );
}

/// The main document has the first of everything; what fails or finds no room after it stays in LaTeX.
#[test]
fn what_goes_wrong_stays_in_latex() {
    let endless = "\\def\\a{\\a\\a}\\a";
    let more = [("b.tex", &doc(endless)[..]), ("c.tex", &doc("C")), ("d.tex", endless), ("e.tex", "E")];
    let c = run("Main", &more);
    assert_eq!(names(&c), ["main.typ", "c.typ", "e.typ"]);
    assert_eq!((file(&c, "b.tex"), file(&c, "d.tex")), (more[0].1, endless));
    let why = "The document's macros expand without end, so these files are kept in LaTeX: `b.tex`, `d.tex`";
    assert_eq!(about(&c)[2], why);

    let files = |n: usize| -> Vec<(String, Vec<u8>)> {
        let many = (0..n).map(|i| (format!("f{i:03}.tex"), b"Text".to_vec()));
        [("main.tex".to_owned(), doc("Main").into_bytes())].into_iter().chain(many).collect()
    };
    let c = convert(files(20), Limits { files: 10, ..Limits::default() }).unwrap();
    assert_eq!((names(&c).len(), about(&c).len()), (10, 2));
    let start = std::time::Instant::now();
    let c = convert(files(1900), Limits::default()).unwrap();
    assert_eq!(names(&c).len(), 1901);
    assert!(start.elapsed().as_secs() < 10, "{:?}", start.elapsed());
}

/// What an unread file cites is in the bibliography, unless that would change the document.
#[test]
fn citations_in_files_that_nothing_reads() {
    let bib = "@book{a, title={A}}\n@book{b, title={B}}\n@book{c, title={C}}";
    let old = "\\cite{a} \\cite{b} \\cite{c} \\cite{d}";
    let entries = |c: &Converted| file(c, "references.bib").matches("title = ").count();
    let c = run("\\section{S}\\label{c}\\cite{a}\\bibliography{r}", &[("old.tex", old), ("older.tex", old), ("r.bib", bib)]);
    assert_eq!((entries(&c), file(&c, "old.typ")), (2, "@a @b #unconverted(\"[c?]\") #unconverted(\"[d?]\")"));
    // A document with no references gets none.
    let c = run("Text\\bibliography{r}", &[("old.tex", old), ("r.bib", bib)]);
    assert!(!c.files.iter().any(|f| f.0 == "references.bib") && !file(&c, "main.typ").contains("bibliography"));
}

/// Operators that use others stand after them, and a document that changes one has its own of both.
#[test]
fn operators_in_operators() {
    let ops = |inner: &str| {
        format!("\\DeclareMathOperator{{\\zin}}{{{inner}}}\\DeclareMathOperator{{\\aout}}{{\\zin^2}}\\DeclareMathOperator{{\\id}}{{id}}")
    };
    let document =
        |inner: &str| format!("\\documentclass{{own}}{}\\begin{{document}}$\\aout$ $\\id$\\end{{document}}", ops(inner));
    let id = "\\documentclass{own}\\DeclareMathOperator{\\id}{Id}\\begin{document}$\\id$\\end{document}";
    let more =
        [("main.tex", &document("in")[..]), ("v/same.tex", &document("in")), ("w/other.tex", &document("on")), ("x/id.tex", id)];
    let c = convert(more.map(|(p, s)| (p.to_owned(), s.as_bytes().to_vec())).into(), Limits::default()).unwrap();
    let template = file(&c, "template.typ");
    assert!(template.ends_with("#let zin = math.op(\"in\")\n#let aout = math.op($zin^2$)"), "{template}");
    assert_eq!((file(&c, "main.typ"), file(&c, "v/same.typ")), ("$aout$ $id$", "$aout$ $id$"));
    assert!(file(&c, "w/other.typ").starts_with("#let zin = math.op(\"on\")\n#let aout = math.op($zin^2$)\n"));
    // Typst has an `id` of its own, which the others mean.
    assert_eq!(file(&c, "x/id.typ"), "$op(\"Id\")$");
}

/// A statement's function has no name that means something in a formula.
#[test]
fn names_of_statements() {
    let c = run(
        "\\newtheorem{prop}{Proposition}\\newtheorem{note}{Note}\\begin{prop}$a \\propto b$\\end{prop}\\begin{note}N\\end{note}",
        &[],
    );
    assert_eq!(file(&c, "main.typ"), "#prop-block[$a prop b$]\n\n#note[N]");
}

#[test]
fn files_kept_for_what_they_are() {
    let subfile = "\\documentclass[main.tex]{subfiles}\\begin{document}\\section{S} $\\rank$\\end{document}";
    let mut files = vec![("main.tex".to_owned(), format!("{HEAD}Main\\end{{document}}").into_bytes())];
    files.push(("s.tex".into(), subfile.into()));
    files.push(("utf16.tex".into(), b"\xff\xfeA\0b\0".to_vec()));
    files.push((format!("{}.tex", "n".repeat(251)), doc("\\input{x}").into()));
    files.push(("x.tex".into(), b"\\section{X}\\ifdefined\\y y\\fi".to_vec()));
    let c = convert(files, Limits::default()).unwrap();
    assert_eq!(file(&c, "s.typ"), "= S\n\n$rank$");
    assert!(c.files.iter().any(|f| f.0 == "utf16.tex"));
    assert!(
        about(&c).contains(&"They could not be read as text, so these files are kept in LaTeX: `utf16.tex`"),
        "{:?}",
        about(&c)
    );
    assert!(c.files.iter().all(|f| f.0.len() <= 255));
}

/// The main document has names of its own for what the others define.
#[test]
fn other_documents_leave_the_main_one_alone() {
    let ops = |def: &str, body: &str| format!("\\documentclass{{own}}{def}\\begin{{document}}{body}\\end{{document}}");
    let red = ops("\\DeclareMathOperator{\\red}{red}", "$\\red(X)$");
    let itself = ops("\\DeclareMathOperator{\\Cov}{\\Cov}", "$\\Cov(X)$");
    let ring = ops("\\DeclareMathOperator{\\opb}{x\\opc}\\DeclareMathOperator{\\opc}{\\opb}", "$\\opb$ $\\opc$");
    let c = run("\\textcolor{red}{word}", &[("a.tex", &red), ("b.tex", &itself), ("c.tex", &ring)]);
    assert_eq!(file(&c, "a.typ"), "$op(\"red\") (X)$");
    let template = file(&c, "template.typ");
    assert!(!template.contains("#let red") && !template.contains("op($Cov$"), "{template}");
    // `ring`: each is defined before it is used.
    let at = |s: &str| template.find(s).unwrap_or_else(|| panic!("no {s} in {template}"));
    assert!((at("#let opb") < at("#let opc")) != template.contains("op($x opc$"), "{template}");
    // A word in a text is no operator, so the section is shared.
    let rank = ops("\\DeclareMathOperator{\\rank}{Rank}", "\\input{s}\n\n$\\rank$");
    let c = run("\\input{s}\n\n$\\rank$", &[("s.tex", "\\section{The rank}"), ("b.tex", &rank)]);
    assert_eq!(names(&c), ["main.typ", "b.typ", "s.typ"]);
}

/// All entries of one document's bibliography are its own.
#[test]
fn a_whole_bibliography() {
    let all = doc("\\nocite{*}\\bibliography{r}");
    let two = doc("\\cite{a}\\cite{c}\\bibliography{r,more}");
    let more = [("aa.tex", &all[..]), ("two.tex", &two), ("r.bib", "@book{a, title={A}}"), ("more.bib", "@book{c, title={C}}")];
    let c = run("\\cite{a}\\bibliography{r}", &more);
    assert!(!file(&c, "references.bib").contains("{C}"));
    assert!(file(&c, "two.typ").contains("references-2.bib"));
    // One that is too large takes only its own document.
    let large = (0..200).map(|i| format!("@misc{{k{i}, note={{{}}}}}", "word ".repeat(100))).collect::<String>();
    let files = [("main.tex", doc("Main")), ("s.tex", doc("\\nocite{*}\\bibliography{r}")), ("r.bib", large)];
    let files = files.map(|(p, s)| (p.to_owned(), s.into_bytes())).into();
    let c = convert(files, Limits { output_bytes: 100_000, ..Limits::default() }).unwrap();
    assert!(c.files.iter().any(|f| f.0 == "s.tex") && c.files.iter().all(|f| f.1.len() < 100_000));
}

/// Each place is counted once, and all of them are.
#[test]
fn what_two_documents_say_about_one_file() {
    let picture = "\\begin{tikzpicture}\\end{tikzpicture}\n\n";
    let shared = format!("\\section{{S}}\\ref{{gone}}\n\n{picture}");
    let supp = doc(&format!("\\input{{s}}\n\n{picture}{picture}"));
    let c = run(&format!("\\input{{s}}\n\n{picture}"), &[("s.tex", &shared), ("supp.tex", &supp)]);
    let count = |kind: &str| c.notes.iter().filter(|n| n.kind == kind).map(|n| n.count).collect::<Vec<_>>();
    assert_eq!((count("unconverted"), count("reference")), (vec![4], vec![1]), "{:?}", c.notes);
}

/// The title of an unread file stays, a `subfiles` part finds what is next to it, and a file that
/// reads a document is one.
#[test]
fn unread_files_of_other_kinds() {
    let part = "\\documentclass[../main]{subfiles}\\begin{document}\\input{part}\n\n\\includegraphics{../figs/a} \\cite{a}\\bibliography{../r}\\end{document}";
    let c = run(
        "\\graphicspath{{figs/}}Main \\cite{a}\\bibliography{r}",
        &[
            ("letter.tex", "\\title{Reply}\\author{Bob}\\date{May}\\maketitle Dear \\includegraphics{a}"),
            ("ch/two.tex", part),
            ("ch/part.tex", "\\section{Part}"),
            ("figs/a.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"9\" height=\"9\"></svg>"),
            ("r.bib", "@book{a, title={A}}"),
            ("long.tex", "\\def\\long{1}\\input{main}"),
        ],
    );
    assert_eq!(file(&c, "letter.typ"), "*Reply*\n\nBob\n\nMay\n\nDear #box(image(\"figs/a.svg\"))");
    assert_eq!(file(&c, "ch/two.typ"), "#include \"part.typ\"\n\n#box(image(\"../figs/a.svg\")) @a");
    assert!(about(&c)[0].ends_with(": `long.typ`"), "{:?}", about(&c));
    let long = c.files.iter().find(|f| f.0 == "long.typ").unwrap();
    assert!(String::from_utf8_lossy(&long.1).contains("#show: paper"));
}
