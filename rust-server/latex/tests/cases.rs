//! One rule at a time: a bit of LaTeX and the Typst it becomes.

use latex_import::{convert, Converted, Limits};

fn run(body: &str, more: &[(&str, &str)]) -> Converted {
    let tex = format!("\\documentclass{{article}}\n\\begin{{document}}\n{body}\n\\end{{document}}\n");
    let mut files = vec![("main.tex".to_owned(), tex.into_bytes())];
    files.extend(more.iter().map(|(p, s)| ((*p).to_owned(), s.as_bytes().to_vec())));
    convert(files, Limits::default()).unwrap()
}

fn file<'a>(c: &'a Converted, name: &str) -> &'a str {
    std::str::from_utf8(&c.files.iter().find(|f| f.0 == name).unwrap().1).unwrap()
}

/// The document's text, without the lines every document starts with.
fn text(c: &Converted) -> String {
    std::str::from_utf8(&c.files[0].1).unwrap().split_once("\n)\n\n").unwrap().1.trim().to_owned()
}

fn check(cases: &[(&str, &str)]) {
    let got: Vec<(String, &str)> = cases.iter().map(|(tex, want)| (text(&run(tex, &[])), *want)).collect();
    let wrong: Vec<String> = cases
        .iter()
        .zip(&got)
        .filter(|(_, (got, want))| got != want)
        .map(|((tex, _), (got, want))| format!("{tex}\n--- now\n{got}\n--- expected\n{want}\n"))
        .collect();
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn macros() {
    check(&[
        ("\\newcommand{\\a}{one}\\a, \\a{}s", "one, ones"),
        ("\\newcommand{\\a}[2]{#2 #1}\\a{x}{y}", "y x"),
        ("\\newcommand{\\a}[2][d]{#1#2}\\a{x} \\a[o]{x}", "dx ox"),
        ("\\def\\a#1:#2.{#2/#1}\\a one:two.", "two/one"),
        ("\\def\\a(#1){<#1>}\\a(x)", "\\<x>"),
        ("\\NewDocumentCommand{\\a}{s O{d} m}{\\IfBooleanTF{#1}{*}{-}#2#3}\\a{x} \\a*[o]{x}", "\\-dx \\*ox"),
        ("\\NewDocumentCommand{\\a}{o m}{\\IfNoValueTF{#1}{none}{#1} #2}\\a{x} \\a[o]{x}", "none x o x"),
        ("\\newcommand{\\a}{out}{\\def\\a{in}\\a} \\a", "in out"),
        ("\\newcommand{\\a}{old}\\let\\b\\a\\renewcommand{\\a}{new}\\b\\ \\a", "old new"),
        ("\\expandafter\\def\\csname my name\\endcsname{x}\\csname my name\\endcsname", "x"),
        ("\\newenvironment{e}[1]{\\textbf{#1} }{ end}\\begin{e}{T}x\\end{e}", "*T* x end"),
        ("\\newif\\ifdraft\\drafttrue\\ifdraft yes\\else no\\fi", "yes"),
        ("\\ifnum 3<5 yes\\else no\\fi \\iffalse a\\else b\\fi", "yesb"),
        ("\\newcommand{\\R}{\\mathbb{R}}\\R{} is $\\R^n$", "$RR$ is $RR^n$"),
        ("\\DeclarePairedDelimiter{\\n}{\\lVert}{\\rVert}$\\n{x} \\n*{x}$", "$norm(x) norm(x)$"),
    ]);
}

/// Commands made in a loop over a list, as cryptography papers do.
#[test]
fn commands_made_in_loops() {
    let preamble = r"\makeatletter
\newcommand\MakeKind[3]{%
  \expandafter\newcommand\csname Declare#1\endcsname[1]{%
    \expandafter\def\csname #2##1\endcsname{\ifx\relax#3\relax ##1\else #3{##1}\fi}}
  \expandafter\newcommand\csname Batch#1\endcsname[1]{%
    \@for\@item:=##1\do{\expandafter\expandafter\csname Declare#1\endcsname\expandafter{\@item}}}
}
\newcommand\MakeKinds[1]{\@for\@kind:=#1\do{\expandafter\MakeKind\@kind}}
\makeatother
\MakeKinds{
  {set}{s}{\mathcal}, % sets
  {Algorithm}{A}{\mathsf},
  {key}{k}{},
  {vector}{v}{\overline}
}
\Batchset{X,R,L}  \BatchAlgorithm{Enc,Dec,,KGen}  \Batchkey{pk,sk}  \Batchvector{q}
";
    let c = run(&format!("{preamble}$\\sX, \\AEnc, \\AKGen, \\kpk, \\vq$"), &[]);
    let plain = run("$\\mathcal{X}, \\mathsf{Enc}, \\mathsf{KGen}, pk, \\overline{q}$", &[]);
    assert_eq!((text(&c), c.notes.len()), (text(&plain), 0));
}

#[test]
fn text_and_escapes() {
    check(&[
        (
            "\\DeclareAcronym{vq}{short = VQE, long = variational solver}\\acrodef{ab}[AB]{a b}\\ac{vq}, \\ac{vq}, \\acs{ab}",
            "variational solver (VQE), VQE, AB",
        ),
        (
            "\\usepackage[acronym,smallcaps]{glossaries}\\newacronym{v}{cat vi}{a method}\\gls{v}, \\gls{v} and \\glspl{v}",
            "a method (#smallcaps[cat vi]), #smallcaps[cat vi] and #smallcaps[cat vi]s",
        ),
        (
            "\\newacronym{v}{vi}{a method}\\setacronymstyle{sc-short-long}\\acrshort{v} is \\setacronymstyle{long-short}\\acrshort{v}",
            "#smallcaps[vi] is vi",
        ),
        ("``a'' --- b--c \\& 5\\% \\#1 \\$2 a\\_b", "\"a\" --- b--c & 5% \\#1 \\$2 a\\_b"),
        ("\\'e \\\"{o} \\v{s} \\c c \\ss{} \\O", "é ö š ç ß Ø"),
        ("\\textbf{Yes}/No/\\textbf{x}", "*Yes*\\/No\\/*x*"),
        ("{\\bf a} \\emph{b \\emph{c}} \\texttt{d\\_e}", "*a* _b #emph[c]_ `d_e`"),
        ("a% comment\nb\n\n= c", "ab\n\n\\= c"),
        ("\\url{http://a.b/c_d} \\href{https://a.b}{x}", "#link(\"http://a.b/c_d\") #link(\"https://a.b\")[x]"),
        ("a\\footnote{b} c", "a#footnote[b] c"),
        ("a\\footnotemark\n\n\\footnotetext{b}\n\nc", "a#footnote[b]\n\nc"),
        ("\\begin{itemize}\\item a\\item b\\end{itemize}", "- a\n- b"),
        ("\\begin{enumerate}\\item a\\begin{enumerate}\\item b\\end{enumerate}\\end{enumerate}", "+ a\n\n  + b"),
        ("\\section{A} x \\subsection*{B}", "= A\n\nx\n\n#heading(level: 2, numbering: none)[B]"),
        ("{\\bf a \\begingroup\\it b\\endgroup c} \\romannumeral 12", "*a* *_b_**c* xii"),
        ("\\href{https://a.b/x%20y}{x} \\lstinline{a % b} \\verb|c%|", "#link(\"https://a.b/x%20y\")[x] `a % b` `c%`"),
        ("a\\received{May} b", "a b"),
    ]);
}

/// Text that would mean something else in Typst.
#[test]
fn text_stays_text() {
    check(&[
        ("\\textbf{/usr/bin} x <- y, x < y", "*\\/usr/bin* x \\<- y, x < y"),
        ("x <\\emph{(a)} /\\textsf{/ b}\u{2028}c", "x \\<_(a)_ \\/\\/ b c"),
        ("\\emph{a\\\\\\nocite{k}} b\\footnote{a\\\\\\nocite{k}}", "_a_ b#footnote[a]"),
        (
            "\\section{A}\\label{s}\\emph{\\cref{s}\\,\\nocite{k}} \\textsf{\\cref{s}}abc \\cref{s}\\ldots x\\textsf{\\foo.}b",
            "= A <s>\n\n_@s _ #ref(<s>)abc #ref(<s>);...x#unconverted(\"\\\\foo\");.b",
        ),
        ("a \\number-5 \\number\\year", "a -5#unconverted(\"\\\\number\")"),
        ("1. a\n12. b 3. c", "1\\. a\n12\\. b 3. c"),
        ("\\section{A}\\label{s}\\cref{s}\\nocite{y}abc \\cref{s}·b", "= A <s>\n\n#ref(<s>)abc #ref(<s>)·b"),
        // The label is written once, whatever the style around it turns into.
        ("\\emph{\\label{x}T\\footnote{a\n\nb}} \\ref{x}", "_#metadata(none) <x>T#footnote[a\n\nb]_ #link(<x>)[x]"),
        ("\\cite[Theorem 5]{gone}", "#unconverted(\"[gone?]\") (Theorem 5)"),
    ]);
    // A language ends the first line of a raw block and can't end the block.
    let c = run("\\inputminted{x``` #panic() ```}{c.txt}", &[("c.txt", "code")]);
    assert_eq!(text(&c), "```\ncode\n```");
    // An upload can't take the place of a file that is written, and only pictures are copied.
    let c = run("\\includegraphics{main.typ}", &[("main.typ", "#panic()")]);
    assert_eq!(c.files.iter().filter(|f| f.0 == "main.typ").count(), 1);
}

#[test]
fn subfiles() {
    let sub = "\\documentclass[main]{subfiles}\\begin{document}two\\end{document}";
    assert_eq!(text(&run("one \\subfile{s} three", &[("s.tex", sub)])), "one two three");
}

#[test]
fn formulas() {
    check(&[
        ("$x_1^2 + \\frac{a}{b}$", "$x_1^2 + a/b$"),
        ("$\\sum_{i=1}^n x_i \\le \\alpha$", "$sum_(i = 1)^n x_i <= alpha$"),
        ("$f(x) = \\begin{cases} 1 & x>0 \\\\ 0 & \\text{else} \\end{cases}$", "$f(x) = cases(1 &x > 0, 0 &\"else\")$"),
        ("$\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$", "$mat(a, b; c, d)$"),
        ("\\[ a = b \\]", "$ a = b $"),
        ("\\begin{align} a &= b \\\\ c &= d \\end{align}", "$\n  a &= b \\\n  c &= d\n$ <eq-1>"),
        ("\\begin{equation}\\label{e} a \\end{equation} See (\\ref{e}).", "$ a $ <e>\nSee @e."),
        ("\\begin{equation} a \\end{equation}\\begin{equation}\\label{eq-1} b \\end{equation}", "$ a $ <eq-2>\n$ b $ <eq-1>"),
        ("$\\operatorname{rank} A$", "$op(\"rank\") A$"),
        (r#"$\big" \left\langle a \right\rangle \left] b \right[$"#, r#"$\" ⟨a⟩ lr(\]b \[)$"#),
        (r#"$x \newline$ and $\hat{a \\}$"#, r#"$x$ and $hat(a)$"#),
        (
            r#"\begin{align} f &= g, \\ [A,B] &= C \\[2pt] d &= e \end{align}"#,
            r#"$
  f &= g, \
  [A, B] &= C \
  d &= e
$ <eq-1>"#,
        ),
        (r#"$X \not\!\perp Y$, $\not\in$"#, r#"$X cancel(perp) Y$, $in.not$"#),
        (
            r#"\begin{align} a \\ \intertext{one}\intertext{two} b \end{align}"#,
            r#"$ a $ <eq-1>
one two
$ b $ <eq-2>"#,
        ),
        (r#"$\boxed{x}; y$"#, r#"$#box(stroke: 0.5pt, inset: 4pt, $display(x)$)\; y$"#),
        (
            r#"$\boxed{\begin{aligned} x = 1, y = 2 \end{aligned}}$"#,
            r#"$#box(stroke: 0.5pt, inset: 4pt, $display(x = 1\, y = 2)$)$"#,
        ),
        (r#"$n\text{th}$ $x \text{ if } y$ $1{,}000$ $x_{\text{for }i}$"#, r#"$n"th"$ $x "if" y$ $1","000$ $x_("for" i)$"#),
        (
            r#"${-}1$ $\underbrace{a+b}_{i,j}$ $\cancelto{0}{x}$ ${\bf a \over b}$ $\genfrac{}{}{}{0}{a}{b}$"#,
            r#"$class("normal", -) 1$ $underbrace(a + b, i\, j)$ $cancel(x)^0$ $frac(bold(upright(a)), bold(upright(b)))$ $lr(a/b)$"#,
        ),
        (
            r#"$\begin{Vmatrix} a\enspace \\ b \end{Vmatrix}$ $\begin{array}{cc}\multicolumn{2}{c}{A}\\ a & b\end{array}$"#,
            r#"$mat(delim: "‖", a #h(0.5em) ; b)$ $mat(delim: #none, A, ""; a, b)$"#,
        ),
        (
            r#"$\frac{\text{$x: y$}}{2}$ $√$ $\frac{⟦a}{b}$ $\operatorname{\$}$ $\operatorname{{}}$"#,
            r#"$frac(x : y, 2)$ $\√$ $frac(\⟦ a, b)$ $op(\$)$ $op("")$"#,
        ),
    ]);
}

#[test]
fn tables() {
    check(&[
        (
            "\\begin{tabular}{l|cr}\\toprule a & b & c \\\\[2pt] \\midrule \\\\[-1ex] d & e & f \\\\ \\bottomrule\\end{tabular}",
            "#align(center, table(\n  columns: 3, align: (left, center, right), stroke: none,\n  table.vline(x: 1, stroke: 0.5pt),\n  table.hline(stroke: 0.8pt),\n  [a], [b], [c],\n  table.hline(stroke: 0.5pt),\n  [d], [e], [f],\n  table.hline(stroke: 0.8pt),\n))",
        ),
        (
            "\\begin{tabular}{*{2}{c}p{2cm}}\\multicolumn{2}{l}{a} & b \\\\ \\cline{1-2} c & & d\\end{tabular}",
            "#align(center, table(\n  columns: (auto, auto, 2cm), align: (center, center, left), stroke: none,\n  table.cell(colspan: 2, align: left)[a], [b],\n  table.hline(end: 2, stroke: 0.5pt),\n  [c], [], [d],\n))",
        ),
        (
            "\\begin{tabular}{cc}\\multirow{2}{*}{a} & b \\\\ & c \\\\ \\multirow{2}{*}{d} & e \\\\ f & g\\end{tabular}",
            "#align(center, table(\n  columns: 2, align: center, stroke: none,\n  table.cell(rowspan: 2)[a], [b],\n  [c],\n  [d], [e],\n  [f], [g],\n))",
        ),
        (
            r#"\begin{tabular}{r@{ -- }l} a & 1 \\ b & 2 \end{tabular}"#,
            r#"#align(center, table(
  columns: 2, align: (right, left), stroke: none,
  [a --], [1],
  [b --], [2],
))"#,
        ),
        (
            r#"\newcolumntype{Y}[1]{>{\centering}p{#1}}\begin{tabular}{lY{2cm}} a & b \end{tabular}"#,
            r#"#align(center, table(
  columns: (auto, 2cm), align: (left, center), stroke: none,
  [a], [b],
))"#,
        ),
        (
            r#"\begin{tabular}{ll} & b \\ \multirow{-2}{*}{e} & f \end{tabular}"#,
            r#"#align(center, table(
  columns: 2, align: left, stroke: none,
  table.cell(rowspan: 2)[e], [b],
  [f],
))"#,
        ),
        (
            r#"\begin{longtable}{l} \caption{T}\\ \hline H \\ \endfirsthead H2 \\ \endhead \hline \endfoot a \\ b \\ \end{longtable}"#,
            r#"#figure(
  table(
    columns: 1, align: left, stroke: none,
    table.hline(stroke: 0.5pt),
    [H],
    [a],
    [b],
    table.hline(stroke: 0.5pt),
  ),
  caption: [T],
)"#,
        ),
        (
            r#"\begin{tabular}{l!{\vrule width 1pt}l@{\extracolsep{\fill}}>{\columncolor{gray}}l} & & b \\ \multicolumn{2}{c}{\multirow{-2}{*}{e}} & f\end{tabular}"#,
            r#"#align(center, table(
  columns: 3, align: left, stroke: none,
  table.vline(x: 1, stroke: 0.5pt),
  table.cell(colspan: 2, rowspan: 2, align: center)[e], table.cell(fill: gray)[b],
  table.cell(fill: gray)[f],
))"#,
        ),
        (
            r#"\begin{table}\caption{T}\begin{tabular}{l}a\end{tabular}\caption*{Note}\end{table}"#,
            r#"#figure(
  kind: table,
  placement: auto,
  grid(
    gutter: 1em,
    table(
      columns: 1, align: left, stroke: none,
      [a],
    ),
    [Note],
  ),
  caption: [T],
)"#,
        ),
    ]);
}

#[test]
fn blocks() {
    check(&[
        (
            r#"\begin{enumerate}[label=(H\arabic*)]\item a \item b\end{enumerate}"#,
            r#"/ (H1): a
/ (H2): b"#,
        ),
        (
            r#"\begin{enumerate}\item a\end{enumerate} x \begin{enumerate}[resume]\item b\end{enumerate}"#,
            r#"+ a

x

#[
  #set enum(start: 2)
  + b
]"#,
        ),
        (
            r#"\begin{description}\item[A:] \leavevmode\par \begin{enumerate}\item[1)] x\end{enumerate}\item[B:] \begin{enumerate}\item[2)] y\item[3)] z\end{enumerate}\end{description}"#,
            r#"/ A: #[
    #set enum(numbering: "1)", full: false)
    + x
  ]
/ B: #[
    #set enum(numbering: "1)", full: false, start: 2)
    + y
    + z
  ]"#,
        ),
        (
            r#"\begin{enumerate}[start=99999999999]\item a\end{enumerate}"#,
            r#"#[
  #set enum(start: 9999)
  + a
]"#,
        ),
        (
            r#"\begin{algorithm}\begin{algorithmic}[1]\State a \label{l} \If{$x$} \State b \EndIf\end{algorithmic}\end{algorithm} line \ref{l}"#,
            r#"#align(center, steps[
  + a #metadata(none) <l>
  + *if* $x$ *then*
    + b
  + *end if*
])

line #link(<l>)[1]"#,
        ),
        (
            r#"\DefineVerbatimEnvironment{V}{Verbatim}{}\begin{V}
\a{b}
\end{V}"#,
            r#"```
\a{b}
```"#,
        ),
        (
            r#"\newtheorem{lem}{Lemma}\begin{lem}[N]\label{l}x\end{lem} \ref{l} \begin{proof}y\end{proof}"#,
            r#"#lem(title: [N])[x] <l>

@l[]

#proof[y]"#,
        ),
        (
            r#"\newtheorem{t}{Theorem}\begin{restatable}{t}{foo}\label{l}x\end{restatable} \foo*"#,
            r#"#t[x] <l>

*@l (restated).* x"#,
        ),
        (
            r#"\renewcommand{\labelenumii}{\arabic{enumi}.\arabic{enumii}}\begin{enumerate}\item a\begin{enumerate}\item b\label{b}\end{enumerate}\end{enumerate} \ref{b}"#,
            r#"+ a

  / 1.1: #metadata(none) <b>b

#link(<b>)[1.1]"#,
        ),
        (
            r#"\begin{enumerate}[label=(\roman*)]\item a\begin{enumerate}\item b\end{enumerate}\end{enumerate}"#,
            r#"#[
  #set enum(numbering: "(i)", full: false)
  + a

    #[
      #set enum(numbering: "(a)", full: false, start: 1)
      + b
    ]
]"#,
        ),
        (
            r#"\begin{algorithmic}\State a \Statex note \State \State c \label{c}\end{algorithmic} \ref{c}"#,
            r#"#steps[
  + a \
    note
  + c #metadata(none) <c>
]

#link(<c>)[2]"#,
        ),
        (
            r#"\usepackage{algorithm2e}\begin{algorithm}\KwIn{q} \While{c}{x\tcp*{why} y\;} \label{a}\end{algorithm}"#,
            r#"#figure(
  kind: "algorithm",
  supplement: [Algorithm],
  placement: auto,
  steps[
    + *Input:* q
    + *while* c *do*
      + x ▷ why
      + y
    + *end*
  ],
) <a>"#,
        ),
        (
            r#"\begin{lstlisting}
[1, 2]
x
\end{lstlisting}"#,
            r#"```
[1, 2]
x
```"#,
        ),
        (
            r#"\begin{figure}\begin{minipage}{3cm}a\subcaption{L}\end{minipage}\caption{M}\end{figure}"#,
            r#"#figure(
  kind: image,
  placement: auto,
  part([a], caption: [L]),
  caption: [M],
)"#,
        ),
    ]);
}

/// The page is as large as the class, `geometry` or the lengths make it; what can't be read changes nothing.
#[test]
fn pages() {
    let page = |start: &str, more: &[(&str, &str)]| {
        let mut files = vec![("main.tex".to_owned(), format!("{start}\\begin{{document}}a\\end{{document}}").into_bytes())];
        files.extend(more.iter().map(|(p, s)| ((*p).to_owned(), s.as_bytes().to_vec())));
        let c = convert(files, Limits::default()).unwrap();
        let Some((_, args)) = file(&c, "main.typ").split_once("paper.with(\n") else { return String::new() };
        let args = args.split_once("\n)\n").unwrap().0;
        args.replace("  ", "")
            .replace("margin: (left: ", "")
            .replace(['\n', ')'], " ")
            .replace("in", "")
            .trim_end_matches([',', ' '])
            .to_owned()
    };
    let unknown = "";
    for (start, want) in [
        // The classes' own sizes.
        ("\\documentclass{article}", "1.86, right: 1.86, top: 1.69, bottom: 1.69"),
        ("\\documentclass[12pt,a4paper]{article}", "paper: \"a4\", 1.44, right: 1.44, top: 1.76, bottom: 1.76 , size: 12pt"),
        ("\\documentclass{llncs}", "1.85, right: 1.85, top: 1.7, bottom: 1.7"),
        ("\\documentclass[conference]{IEEEtran}", "0.68, right: 0.68, top: 0.75, bottom: 1 , columns: 2, column-gap: 0.17"),
        (
            "\\documentclass[format=sigconf]{acmart}",
            "0.75, right: 0.75, top: 1.16, bottom: 1.18 , columns: 2, column-gap: 0.33, size: 9pt",
        ),
        (
            "\\documentclass[twocolumn]{article}\\usepackage{usenix-2020-09}",
            "0.75, right: 0.75, top: 1, bottom: 1 , columns: 2, column-gap: 0.33",
        ),
        (
            "\\documentclass[5p,twocolumn]{elsarticle}",
            "paper: \"a4\", 0.52, right: 0.52, top: 1.13, bottom: 1.13 , columns: 2, column-gap: 0.25",
        ),
        ("\\documentclass{own}", unknown),
        // `geometry`.
        ("\\documentclass{own}\\usepackage[margin=1in]{geometry}", "1, right: 1, top: 1, bottom: 1"),
        (
            "\\documentclass{own}\\usepackage[a4paper]{geometry}\\geometry{hmargin={2cm,3cm},top=1in}",
            "paper: \"a4\", 0.79, right: 1.18, top: 1, bottom: 1.4",
        ),
        ("\\documentclass{own}\\usepackage[total={6in,8in}]{geometry}", "1.25, right: 1.25, top: 1.2, bottom: 1.8"),
        (
            "\\documentclass{own}\\newcommand\\m{2in}\\usepackage[inner=\\m,textwidth=.5\\paperwidth,vmargin=1in]{geometry}",
            "2, right: 2.25, top: 1, bottom: 1",
        ),
        ("\\documentclass{own}\\usepackage[margin=\\wide]{geometry}", unknown),
        ("\\documentclass{own}\\usepackage[margin=9in]{geometry}", unknown),
        ("\\documentclass{own}\\usepackage[paperwidth=5in,margin=1in]{geometry}", unknown),
        // LaTeX's lengths.
        (
            "\\documentclass[11pt]{article}\\setlength{\\textwidth}{6.5in}\\oddsidemargin=0pt",
            "1, right: 1, top: 1.76, bottom: 1.76 , size: 11pt",
        ),
        (
            "\\documentclass{article}\\addtolength\\textwidth{1in}\\addtolength\\oddsidemargin{-.5in}",
            "1.36, right: 1.36, top: 1.69, bottom: 1.69",
        ),
        (
            "\\documentclass{own}\\setlength{\\textwidth}{\\paperwidth}\\addtolength{\\textwidth}{-2in}",
            "1, right: 1, top: 1, bottom: 1",
        ),
        ("\\documentclass{own}\\setlength{\\textwidth}{\\wide}", unknown),
        ("\\documentclass{article}\\usepackage{fullpage}", "1, right: 1, top: 1, bottom: 1.42"),
    ] {
        assert_eq!(page(start, &[]), want, "{start}");
    }
    let own = "\\documentclass{own}\\usepackage{own}";
    let style = "\\newif\\ifwide\\DeclareOption{x}{\\textwidth 1in}\\textwidth 6 true in\\def\\x#1{\\textwidth=#1}\\setlength\\topmargin{0pt}";
    assert_eq!(page(own, &[("own.sty", style)]), "1.25, right: 1.25, top: 1, bottom: 1");
    // Under a condition it may not hold.
    assert_eq!(page(own, &[("own.sty", "\\textwidth 6in\\ifwide\\textwidth 7in\\fi")]), unknown);
    let load = "\\ifwide\\input{size}\\fi";
    assert_eq!(page(own, &[("own.sty", load), ("size.tex", "\\textwidth 6in")]), unknown);
    assert_eq!(
        page(own, &[("own.sty", "\\DeclareOption*{\\textwidth 1in}\\newlength\\w\\setlength\\w{6in}\\textwidth=\\w")]),
        page(own, &[("own.sty", "\\textwidth 6in")])
    );
    // The sizes of a package known here hold, whatever its file does.
    let known = "\\documentclass{own}\\usepackage{fullpage}";
    assert_eq!(page(known, &[("fullpage.sty", "\\textwidth 2in")]), page(known, &[]));
    // The text's own changes are not the page's.
    assert_eq!(page("\\documentclass{own}\\begin{document}\\setlength{\\textwidth}{6in}", &[]), unknown);
}

/// Typst doesn't break a formula in brackets, so a wide list in the text is cut after its commas.
#[test]
fn wide_lists_in_the_text() {
    let start = "\\documentclass[twocolumn]{article}\\newcommand\\s[1]{\\mathsf{#1}}\\DeclareMathOperator\\Rec{Reconstruct}\\DeclareMathOperator\\Lim{\\underset{\\to}{L}}\\begin{document}";
    let written = |tex: &str| {
        let c = convert(vec![("main.tex".into(), format!("{start}{tex}\\end{{document}}").into())], Limits::default()).unwrap();
        file(&c, "main.typ").split_once(")\n\n").unwrap().1.trim().to_owned()
    };
    let list = "\\s{Prepare}, \\s{Collect}, f(x, y), \\s{PreCompute}, \\s{Reconstruct}";
    let cut = "sans(\"Prepare\"),$ $sans(\"Collect\"),$ $f(x, y),$ $sans(\"PreCompute\"),$ $sans(\"Reconstruct\")";
    for (tex, want) in [
        (format!("$T = ({list})$."), format!("$T = \\({cut}\\)$.")),
        (format!("$({list})_i^2$"), format!("$\\({cut}\\)_i^2$")),
        (format!("$({list}, x_{{j_k}})$"), format!("$\\({cut},$ $x_(j_k)\\)$")),
        (format!("$\\{{{list}\\}}$"), format!("$\\{{{cut}\\}}$")),
        (format!("$\\langle {list} \\rangle$"), format!("$\\⟨{cut}\\⟩$")),
        (format!("$\\left[{list}\\right]$"), format!("$\\[{cut}\\]$")),
        (format!("$(a, b, c, ({list}))$"), format!("$\\(a,$ $b,$ $c,$ $\\({cut}\\)\\)$")),
        (format!("$(f(x^2), {list})$"), format!("$\\(f(x^2),$ ${cut}\\)$")),
        (format!("$\\llbracket {list} \\rrbracket$"), format!("$\\⟦{cut}\\⟧$")),
        (format!("${list}$"), format!("${cut}$")),
        // An operator is as wide as what it shows.
        ("$(\\Rec, \\Rec, \\Rec, x)$".into(), "$\\(Rec,$ $Rec,$ $Rec,$ $x\\)$".into()),
    ] {
        assert_eq!(written(&tex), want, "{tex}");
    }
    // What fits stays, and so does all that is more than a plain list.
    let same = cut.replace("$ $", " ");
    let mat = "mat(delim: #none, 1, 2, 3; 4, 5, 6; 7, 8, 9)";
    let matrix = "\\begin{matrix}1&2&3\\\\4&5&6\\\\7&8&9\\end{matrix}";
    for (tex, want) in [
        ("$(x_1, x_2, \\dots, x_n) \\in \\{0, 1\\}$".into(), "$(x_1, x_2, dots.h, x_n) in {0, 1}$".into()),
        ("$(\\Rec, \\Rec, \\Rec \\Rec)$".into(), "$(Rec, Rec, Rec Rec)$".into()),
        (format!("$(a, ({list}))$"), format!("$(a, ({same}))$")),
        (format!("$[{list})$"), format!("$[{same})$")),
        (format!("$x \\in [0, n), ({list})$"), format!("$x in [0, n), ({same})$")),
        (format!("$({list}$"), format!("$\\({same}$")),
        (format!("$({list}, \\frac12)$"), format!("$({same}, 1/2)$")),
        (format!("$({list}, \\sum_i x_i)$"), format!("$({same}, sum_i x_i)$")),
        (format!("$({list}, \\ref{{a}})$"), format!("$({same}, #unconverted(\"a?\"))$")),
        ("$(\\Rec, \\Rec, \\Rec, \\Lim)$".into(), "$(Rec, Rec, Rec, Lim)$".into()),
        // Brackets that Typst makes higher would stand in lower ones.
        (
            "$\\{(x_i^2, \\Rec), (x_j^2, \\Rec), (x_k^2, \\Rec), (x_l^2, \\Rec)\\}$".into(),
            "${(x_i^2, Rec), (x_j^2, Rec), (x_k^2, Rec), (x_l^2, Rec)}$".into(),
        ),
        (
            "$\\alpha_1 = 0.1, \\quad \\beta_1 = 0.25, \\quad \\gamma_1 = 3.5, \\quad \\delta_1 = 5$".into(),
            "$alpha_1 = 0.1, quad beta_1 = 0.25, quad gamma_1 = 3.5, quad delta_1 = 5$".into(),
        ),
        (
            format!("\\begin{{tabular}}{{l}}$({list})$\\end{{tabular}}"),
            format!("#align(center, table(\n  columns: 1, align: left, stroke: none,\n  [$({same})$],\n))"),
        ),
        (format!("$\\overline{{{list}}}$"), format!("$overline({})$", same.replace("),", ")\\,"))),
        (format!("\\[({list})\\]"), format!("$ ({same}) $")),
        (format!("$x_1, x_2, \\\\ {list}$"), format!("$x_1, x_2, \\ {same}$")),
        (format!("$\\left[{matrix}, a, b, {matrix}, {matrix}\\right]$"), format!("$[{mat}, a, b, {mat}, {mat}]$")),
        (
            "$\\left(\\sum_{i=1}^{n} x_{i,j}^2 + \\sum_{i=1}^{n} y_{i,j}^2 + \\lambda\\right)^{1/2}$".into(),
            "$(sum_(i = 1)^n x_(i, j)^2 + sum_(i = 1)^n y_(i, j)^2 + lambda)^(1\\/2)$".into(),
        ),
        (
            format!("$\\textcolor{{red}}{{i \\in \\llbracket 0, n), T = ({list})}}$"),
            format!("$text(fill: #red, i in ⟦0, n)\\, T = ({same}))$"),
        ),
    ] {
        assert_eq!(written(&tex), want, "{tex}");
    }
}

/// `\newpage` and the like end the paragraph, and the page where Typst allows it. What only makes space
/// keeps the words around it apart.
#[test]
fn ends_of_pages() {
    let end = "#pagebreak(weak: true)";
    check(&[
        ("a.\\newpage b", &format!("a.\n\n{end}\n\nb")),
        ("a\\clearpage\n\n\\newpage\\section{b}", &format!("a\n\n{end}\n\n= b")),
        ("{\\bf a\\eject}b", &format!("*a*\n\n{end}\n\nb")),
        ("\\begin{proof}a\\newpage b\\end{proof}", &format!("#proof[\n  a\n\n  {end}\n\n  b\n]")),
        // Not in a list, a box or a float.
        ("\\begin{itemize}\\item a\\newpage b\\end{itemize}", "- a\n\n  b"),
        ("\\begin{quote}a\\clearpage b\\end{quote}", "#quote(block: true)[\n  a\n\n  b\n]"),
        // After the line it stands in.
        ("a\\pagebreak b", "a b"),
        ("a\\pagebreak\n\nb", &format!("a\n\n{end}\n\nb")),
        ("\\pagebreak a\\pagebreak[2]\n\nb", &format!("{end}\n\na\n\nb")),
        ("a\\vfill b\\vskip 2mm c\\hrule d", "a\n\nb\n\nc\n\nd"),
        ("a\\bigskip b \\smallskip c\\vspace{2mm}d", "a b c d"),
        ("a\\vspace{2mm}, b\\bigskip\\footnote{c}", "a, b#footnote[c]"),
        ("a\n\n\\pagebreak[4] b", &format!("a\n\n{end}\n\nb")),
        // Not between the title and the text, or the text and its end mark.
        ("\\clearpage\\maketitle a", "a"),
        ("\\begin{proof}a \\qed\\clearpage\\end{proof}", &format!("#proof[a]\n\n{end}")),
    ]);
    let early = "\\documentclass{own}Printed $x$ \\textbf{b} \\pagebreak\\begin{document}a\\end{document}";
    let c = convert(vec![("main.tex".into(), early.into())], Limits::default()).unwrap();
    assert!(!file(&c, "main.typ").contains("break"));
    let two = "\\documentclass[twocolumn]{article}\\begin{document}a\\newpage b\\clearpage c\\end{document}";
    let c = convert(vec![("main.tex".into(), two.into())], Limits::default()).unwrap();
    assert!(file(&c, "main.typ").ends_with(&format!("a\n\n#colbreak(weak: true)\n\nb\n\n{end}\n\nc\n")));
}

/// `mat` draws no lines around an array, so one that has them is a table.
#[test]
fn ruled_arrays() {
    let array = |spec: &str, rows: &str| text(&run(&format!("$\\begin{{array}}{{{spec}}}{rows}\\end{{array}}$"), &[]));
    assert_eq!(
        array("|c|c|", "\\hline a & b \\\\ \\hline c & \\\\ \\hline"),
        "$#ruled(table(\n  columns: 2, align: center,\n  [$a$], [$b$],\n  [$c$], [],\n))$"
    );
    assert_eq!(
        array("|l", "a \\\\ \\hline \\hline b"),
        "$#ruled(table(\n  columns: 1, align: left, stroke: none,\n  table.vline(x: 0, stroke: 0.5pt),\n  [$a$],\n  table.hline(stroke: 0.5pt),\n  [$b$],\n))$"
    );
    assert_eq!(
        array("c", "a \\\\ \\hline"),
        "$#ruled(table(\n  columns: 1, align: center, stroke: none,\n  [$a$],\n  table.hline(stroke: 0.5pt),\n))$"
    );
    // Tables in tables have an end in Typst.
    let nested = |n: usize| format!("{}a{}", "\\begin{array}{|c|}\\hline ".repeat(n), "\\end{array}".repeat(n));
    let deep = text(&run(&format!("${}$", nested(9)), &[]));
    assert_eq!(deep.matches("#ruled(").count(), 3);
    assert_eq!(array("c|c", "a & b \\\\ \\hline c & d"), "$mat(delim: #none, augment: #(hline: 1, vline: 1), a, b; c, d)$");
}

/// A title page without `\title` stays in its order, with its sizes, and notes stand at their marks.
#[test]
fn title_made_by_hand() {
    let names = "{\\large A\\footnotemark[1]\\quad B\\footnotemark[2] C\\footnotemark[1]\\par}";
    let page = format!(
        "\\begin{{center}}{{\\LARGE One\\\\ two\\par}}{names}\\end{{center}}\\footnotetext[1]{{X}}\\footnotetext[2]{{Y}}
        \\begin{{abstract}}Sum.\\end{{abstract}}"
    );
    check(&[
        (
            &page,
            "#align(center)[\n  #text(size: 1.7em)[One \\\n  two]\n\n  #text(size: 1.2em)[A#footnote[X] <note-0>#h(1em)B#footnote[Y] C#footnote(<note-0>)]\n]\n\n#align(center)[*Abstract*]\n\n#quote(block: true)[Sum.]",
        ),
        // Only for lines that stand alone.
        ("a {\\Large b} c", "a b c"),
        ("{\\Large a}\\\\ b", "#text(size: 1.4em)[a] \\\nb"),
        ("{\\bfseries\\small a}\n\nb", "#text(size: 0.9em)[*a*]\n\nb"),
        ("\\section{\\large a}", "= a"),
        ("{a\\par}b", "a\n\nb"),
        // The blanks at the ends of a size are not the line's.
        ("{\\Large a\\\\} b", "#text(size: 1.4em)[a] \\\nb"),
        // An outline repeats a heading, so a label can't be in it.
        (
            "\\section{A\\footnotemark[1]} b\\footnotemark[1] c\\footnotemark[1]\\footnotetext[1]{X}",
            "= A#footnote[X]\n\nb#footnote[X] <note-0> c#footnote(<note-0>)",
        ),
        // Two marks that wait: neither is sure to be the one.
        ("a\\footnotemark b\\footnotemark\n\n\\footnotetext{c}", "ab\n\n#place(hide[#footnote[c]])"),
    ]);
    let c = run("\\begin{abstract}Sum.\\end{abstract}a", &[]);
    assert!(file(&c, "main.typ").contains("abstract: [\n    Sum.\n  ]"));
}

/// `figure*` is as wide as the page, with a caption or without, and wherever it stands.
#[test]
fn figures_over_both_columns() {
    let start = "\\documentclass[twocolumn]{article}\\begin{document}";
    let run = |body: &str| {
        let c = convert(vec![("main.tex".into(), format!("{start}{body}\\end{{document}}").into())], Limits::default()).unwrap();
        file(&c, "main.typ").split_once(")\n\n").unwrap().1.trim().to_owned()
    };
    let figure = |text: &str| format!("\\begin{{figure*}}{text}\\end{{figure*}}");
    let wide = |name: &str| {
        let numbering = if name.contains("caption") { "" } else { "  numbering: none,\n" };
        format!("#figure(\n  kind: image,\n{numbering}  placement: auto,\n  scope: \"parent\",\n  {name},\n)")
    };
    let (a, b) = (figure("a"), figure("b\\caption{B}"));
    let (wide_a, wide_b) = (wide("[a]"), wide("[b],\n  caption: [B]"));
    assert_eq!(run(&format!("{a}{b}")), format!("{wide_a}\n\n{wide_b}"));
    // Out of the list, which is as wide as its column.
    let list = format!("\\begin{{itemize}}\\item x {a}\\item y {b}\\end{{itemize}}");
    assert_eq!(run(&format!("{list} z")), format!("- x\n- y\n\n{wide_a}\n\n{wide_b}\n\nz"));
    // A figure after it follows it out, or their numbers would change places.
    let column = figure("c\\caption{C}").replace('*', "");
    let list = format!("\\begin{{itemize}}\\item x {b}\\item y {column}\\end{{itemize}}");
    let column = "#figure(\n  kind: image,\n  placement: auto,\n  [c],\n  caption: [C],\n)";
    assert_eq!(run(&list), format!("- x\n- y\n\n{wide_b}\n\n{column}"));
    let indented = wide_a.replace('\n', "\n  ");
    assert_eq!(run(&format!("\\begin{{proof}}x {a} y\\end{{proof}}")), format!("#proof[\n  x\n\n  {indented}\n\n  y\n]"));
    // One column: where it stands.
    assert_eq!(text(&self::run(&a, &[])), "#align(center)[a]");
}

/// Two pictures side by side keep a caption and a number each.
#[test]
fn two_captions_in_a_figure() {
    let half = |l: &str| {
        format!("\\begin{{minipage}}{{.5\\textwidth}}\\includegraphics{{a}}\\caption{{{l}}}\\label{{{l}}}\\end{{minipage}}")
    };
    let c = run(&format!("\\begin{{figure}}{}{}\\end{{figure}} \\ref{{x}}, \\ref{{y}}", half("x"), half("y")), &[("a.png", "")]);
    let t = text(&c);
    assert!(
        t.contains("columns: (1fr, 1fr)") && t.contains("caption: [x],\n    ) <x>") && t.contains("caption: [y],\n    ) <y>"),
        "{t}"
    );
    assert!(t.ends_with("@x[], @y[]"), "{t}");
}

/// A box with a caption but no figure around it, in a list or a statement, becomes a figure there.
#[test]
fn lone_captions_in_lists_and_statements() {
    let b = "\\begin{mdframed}Box\\end{mdframed}\\captionof{figure}{Cap}\\label{x}";
    let item = format!("\\begin{{description}}\\item[A] Text {b}\\end{{description}}");
    let proof = format!("\\begin{{proof}}Text {b}\\end{{proof}}");
    let nested = format!("\\begin{{definition}}Text {item}\\end{{definition}}");
    for body in [&item, &proof, &nested] {
        let t = text(&run(&format!("\\newtheorem{{definition}}{{Definition}}{body} \\ref{{x}}"), &[]));
        assert!(t.contains("caption: [Cap],") && t.contains(") <x>") && t.ends_with("@x[]"), "{t}");
    }
    let list = "\\begin{itemize}\\item Text\n\n\\begin{tabular}{l}A\\end{tabular}\\captionof{table}{Cap}\\label{x}\\end{itemize}";
    for around in ["quote", "mdframed", "center", "minipage}{4cm"] {
        let end = around.split('}').next().unwrap();
        let t = text(&run(&format!("\\begin{{{around}}}{list}\\end{{{end}}} \\ref{{x}}"), &[]));
        assert!(t.contains("caption: [Cap],") && t.ends_with("@x[]"), "{t}");
    }
}

/// The label of a list item stands before its figure, not in it.
#[test]
fn a_labelled_item_that_starts_with_a_picture() {
    let item = "\\begin{enumerate}\\item\\label{i} \\includegraphics{a.png}\\captionof{figure}{Cap}\\end{enumerate}\\ref{i}";
    let png = "\u{89}PNG";
    let t = text(&run(item, &[("a.png", png)]));
    assert_eq!(t, "+ #metadata(none) <i>\n\n  #figure(\n    kind: image,\n    unconverted(\"Image: a.png\"),\n    caption: [Cap],\n  )\n\n#link(<i>)[1]");
}

/// A table gets smaller text when it is wide for its column, but not for a cell that wraps.
#[test]
fn wide_tables_are_smaller() {
    let row = |cell: &str, n| vec![cell; n].join("&") + "\\\\";
    let table = |cols: &str, rows: String| {
        let t = text(&run(&format!("\\documentclass{{article}}\\begin{{tabular}}{{{cols}}}{rows}\\end{{tabular}}"), &[]));
        t.split("text(size: ").skip(1).map(|s| s.split(',').next().unwrap().to_owned()).collect::<Vec<_>>()
    };
    let numbers = |n| table(&"l".repeat(n), row("0.1234", n));
    assert_eq!([numbers(8), numbers(10), numbers(16)].concat(), ["0.85em", "0.7em"]);
    let note = "\\multicolumn{3}{l}{".to_owned() + &"A long note. ".repeat(20) + "}\\\\";
    let words = format!("a & {}", "words ".repeat(40));
    let formulas = table("llllll", row("$1.23^{+0.11}_{-0.12}$", 6) + &row("$\\mathbf{0.91}$", 6) + &row("$\\frac{a+b}{c+d}$", 6));
    assert_eq!(formulas, [""; 0]);
    assert_eq!([table("lll", row("0.1234", 3) + &note), table("lp{5cm}", words.clone()), table("ll", words)].concat(), [""; 0]);
    // Two beside each other have half the width each.
    let half = format!("\\begin{{minipage}}{{0.48\\linewidth}}\\begin{{tabular}}{{lllll}}{}\\end{{tabular}}\\end{{minipage}}", row("0.1234", 5));
    let t = text(&run(&format!("\\documentclass{{article}}\\begin{{table}}{half} {half}\\end{{table}}"), &[]));
    assert_eq!(t.matches("text(size: 0.85em, table(").count(), 2, "{t}");
    // One in a cell is made smaller with the table around it.
    let inner = format!("\\begin{{tabular}}{{llll}}{}\\end{{tabular}}", row("0.1234", 4));
    assert_eq!(table("llllllll", row(&inner, 8)), ["0.7em"]);
}

/// The table of contents repeats a heading, so no label may stand in it.
#[test]
fn numbered_formulas_in_headings() {
    let title = "{A \\begin{equation}\\label{e} x \\end{equation} B} \\eqref{e}";
    check(&[
        (&format!("\\section{title}"), "= A $ x $ B <e>\n\n@e"),
        ("\\section{A \\begin{equation}\\label{e} x \\end{equation}} By Eq.~\\eqref{e}.", "= A $ x $ <e>\n\nBy @e."),
        (&format!("\\section*{title}"), "#heading(numbering: none)[A $ x $ B] <e>\n\n#link(<e>)[A B]"),
    ]);
}

/// In a box, `\captionof` is the caption of the figure around it, or else of a figure of its own.
#[test]
fn captions_in_boxes() {
    let boxed =
        |l: &str| format!("\\begin{{mdframed}}Box\\captionof{{figure}}{{{l}}}\\label{{{l}}} \\label{{{l}2}}\\end{{mdframed}}");
    let refs = "\\ref{x}, \\ref{x2}";
    let one = text(&run(&format!("\\begin{{figure}}{}\\end{{figure}} {refs}", boxed("x")), &[]));
    assert!(one.contains("  ],\n  caption: [x],\n) <x>") && one.ends_with("@x[], @x[]"), "{one}");
    let two = text(&run(&format!("\\begin{{figure}}{}{}\\end{{figure}} {refs}, \\ref{{y}}", boxed("x"), boxed("y")), &[]));
    let alone = text(&run(&format!("{}{}\n\n{refs}, \\ref{{y}}", boxed("x"), boxed("y")), &[]));
    for t in [two, alone] {
        assert!(t.contains("caption: [x],\n") && t.contains("caption: [y],\n") && t.ends_with("@x[], @x[], @y[]"), "{t}");
    }
    // The parts of a figure and the cells of a long table keep theirs.
    let part = "\\begin{tcolorbox}a\\subcaption{P}\\end{tcolorbox}";
    let parts = text(&run(&format!("\\begin{{figure}}{part}{part}\\caption{{M}}\\end{{figure}}"), &[]));
    assert_eq!((parts.matches("#figure(").count(), parts.contains("caption: [M]")), (1, true), "{parts}");
    let cell = text(&run(&format!("\\begin{{longtable}}{{ll}}a&{}\\\\\\end{{longtable}}", boxed("x")), &[]));
    assert!(cell.contains("[x]") && !cell.contains("caption:"), "{cell}");
    // A figure in a box isn't taken into the next one, which would swap their numbers.
    for first in ["\\begin{center}a\\captionof{figure}{A}\\end{center}", "\\begin{figure}[H]a\\caption{A}\\end{figure}"] {
        let next = "\\begin{center}b\\captionof{figure}{B}\\end{center}";
        let t = text(&run(&format!("\\begin{{mdframed}}{first}\\end{{mdframed}}{next}"), &[]));
        let (a, b) = (t.find("caption: [A]").unwrap(), t.find("caption: [B]").unwrap());
        assert!(a < b && t[a..b].contains("#figure("), "{t}");
    }
}

const BIB: &str = "@string{jj = \"J.~Tests\"}
@article{Doe:20, author = {Doe, Jane and M{\\\"u}ller, K.}, title = {The {$L^2$} case}, year = 2020, journal = jj}
@comment{x}
@misc{other, title = \"Not cited\"}";

#[test]
fn citations() {
    let c = run("As \\cite{Doe:20} and \\citep[see][p.~3]{Doe:20} say; \\cite{gone}.\\bibliography{r}", &[("r.bib", BIB)]);
    assert_eq!(text(&c), "As @Doe:20 and see @Doe:20[p.~3] say; #unconverted(\"[gone?]\").\n\n#bibliography(\"references.bib\", title: [References], style: \"ieee\")");
    assert_eq!(file(&c, "references.bib"), "@article{Doe:20,\n  author = {Doe, Jane and Müller, K.},\n  title = {{The $L^2$ case}},\n  journal = {{J. Tests}},\n  year = {2020},\n}\n\n");
    assert_eq!(c.notes.iter().map(|n| (n.kind, n.line)).collect::<Vec<_>>(), [("citation", Some(3))]);

    // Only the .bbl came with the paper: BibTeX's, then biber's.
    let list = "\\begin{thebibliography}{9}\n\\bibitem{a} A. Author. \\newblock \\emph{Title}, 2001.\n\\end{thebibliography}";
    let c = run("See \\cite{a}.\\bibliography{r}", &[("main.bbl", list)]);
    assert_eq!(text(&c), "See @a.\n\n#heading(numbering: none)[References]\n\n#reference[A. Author. _Title_, 2001.] <a>");
    // A key may be in two lists; its label is written once.
    let c = run(&format!("See \\cite{{a}}.{list}{list}"), &[]);
    assert_eq!(text(&c).matches(" <a>").count(), 1);
    // A list inside something else is found too, and the .bib isn't written next to it.
    for (from, to) in [("\\begin{center}", "\\end{center}"), ("\\begin{framed}", "\\end{framed}"), ("\\footnote{", "}")] {
        let c =
            run(&format!("\\cite{{Doe:20}}{from}{}{to}\\bibliography{{r}}", list.replace("{a}", "{Doe:20}")), &[("r.bib", BIB)]);
        assert_eq!((text(&c).matches(" <Doe:20>").count(), text(&c).contains("#bibliography")), (1, false), "{}", text(&c));
    }
    let c = run("\\cite{Doe:20}\\begin{framed}\\bibliography{r}\\end{framed}", &[("r.bib", BIB)]);
    assert_eq!(text(&c).matches("#bibliography(").count(), 1);
    let twice = "\\begin{biblist}\\bib{a}{article}{title={X}}\\bib{a}{article}{title={Y}}\\end{biblist}";
    assert_eq!(file(&run(&format!("{twice}{twice}"), &[]), "references.bib").matches("{a,").count(), 1);
    // mciteplus, whose own definitions don't count.
    let sty = "\\newenvironment{mcitethebibliography}[1]{LIST}{END}";
    let list = "\\begin{mcitethebibliography}{9}\n\\mciteSetBstSublistMode{n}\n\\mciteSetBstMaxWidthForm[0em]{subitem}{x}\n\\mciteSetBstSublistLabelBeginEnd{x}{y}{z}\n\\bibitem{a}\nA. Author, 2001\\relax\n\\mciteBstWouldAddEndPuncttrue\n\\mciteSetBstMidEndSepPunct{\\mcitedefaultmidpunct}\n{\\mcitedefaultendpunct}{\\mcitedefaultseppunct}\\relax\n\\EndOfBibitem\n\\end{mcitethebibliography}";
    let c = run("\\usepackage{mciteplus}See \\cite{*a}.\\bibliography{r}", &[("main.bbl", list), ("mciteplus.sty", sty)]);
    assert_eq!(text(&c), "See @a.\n\n#heading(numbering: none)[References]\n\n#reference[A. Author, 2001] <a>");
    let biber = "\\entry{a}{article}{}\n\\name{author}{2}{}{%\n{{hash=1}{%\nfamily={Doe},\nfamilyi={D},\ngiven={Jane}}}%\n{{hash=2}{%\nfamily={WHO}}}%\n{{hash=3}{Roe}{R.}{Ann}{A.}{}{}{Jr.}{J.}}%\n}\n\\list{publisher}{1}{%\n{Press}%\n}\n\\field{title}{On {Tests}}\n\\field{year}{2001}\n\\verb{doi}\n\\verb 10.1/x_y\n\\endverb\n\\endentry";
    let c = run("See \\cite{a}.\\printbibliography", &[("main.bbl", biber)]);
    assert_eq!(file(&c, "references.bib"), "@article{a,\n  author = {Doe, Jane and {WHO} and Roe, Jr., Ann},\n  publisher = {{Press}},\n  title = {{On Tests}},\n  doi = {10.1/x_y},\n  year = {2001},\n}\n\n");
}

/// Parts of an entry that a reader would miss: article numbers, eprints, notes, biber's prefix.
#[test]
fn bibliography_fields() {
    let bib = r#"
@article{a, author={{The {ABC} Group} and Gabriel {Garc{\'i}a M{\'a}rquez}}, title={CO$_2$}, journal={J}, volume={D15}, eid={012}, month=mar, year=2001, doi={DOI: 10.1/x}}
@misc{b, title={U}, note={In preparation}, url={http://a.org:80/x|y}}
@misc{c, title={V}, eprint={2001.00001}}
@misc{d, title={V}, eprint={123}, eprinttype={jstor}}
@inproceedings{e, title={W}, crossref={PP}}
@proceedings{pp, title={Whole}, subtitle={Part}}"#;
    let c = run("\\cite{a,b,c,d,e}\\bibliography{r}", &[("r.bib", bib)]);
    let got = file(&c, "references.bib");
    for part in [
        "author = {{The ABC Group} and Gabriel {García Márquez}}",
        "title = {{CO$\"\"_2$}}",
        "journal = {{J, vol. D15}}",
        "url = {http://a.org:80/x%7Cy}",
        "publisher = {{jstor: 123}}",
        "booktitle = {{Whole: Part}}",
        "pages = {0\u{2060}12}",
        "month = {mar}",
        "doi = {10.1/x}",
        "publisher = {{In preparation}}",
        "publisher = {{arXiv:2001.00001}}",
    ] {
        assert!(got.contains(part), "{part} is not in\n{got}");
    }
}

/// What can't be converted stays where it was, marked, and is in the report with its line.
#[test]
fn leftovers() {
    let c = run(
        "a \\strange{b} $x \\odd y$\n\\begin{tikzpicture}\n\\draw (0,0);\n\\end{tikzpicture}\n\\includegraphics{no.png} \\ref{gone} \\input{lost}",
        &[],
    );
    assert_eq!(text(&c), "a #unconverted(\"\\\\strange\")b $x #unconverted(\"\\\\odd\") y$\n\n#unconverted(```tex\n\\begin{tikzpicture}\n\\draw (0,0);\n\\end{tikzpicture}\n```)\n\n#unconverted(\"Image: no.png\") #unconverted(\"gone?\") #unconverted(\"\\\\input{lost}\")");
    let notes: Vec<String> = c.notes.iter().map(|n| format!("{} {:?} {}", n.kind, n.line, n.text)).collect();
    assert_eq!(
        notes,
        [
            "unconverted Some(3) The command `\\strange`",
            "unconverted Some(3) The command `\\odd`",
            "unconverted Some(4) The environment `tikzpicture`",
            "image Some(7) The image `no.png` can't be shown: no picture of this name is in the upload",
            "input Some(7) `lost` is not among the uploaded files",
            "reference Some(7) The reference `gone` points to nothing in the document",
        ]
    );
}
