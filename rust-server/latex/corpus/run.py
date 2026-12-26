#!/usr/bin/env python3
"""Converts one half of the test papers and measures the result. See corpus/README.md.

usage: python3 -I run.py <corpus dir> <ids.tsv> <dev|held> <convert binary> [id ...]

Needs `typst` 0.14.2 and `pdftotext` on PATH. Writes <corpus>/out/<half>/<id>/ and results.tsv there.
"""
import collections, html, json, os, re, shutil, signal, statistics, subprocess, sys, time

import importlib.util

sys.dont_write_bytecode = True
from pathlib import Path

spec = importlib.util.spec_from_file_location("fetch", Path(__file__).with_name("fetch.py"))
fetch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fetch)

DROP_ENVS = "equation|align|alignat|flalign|gather|multline|eqnarray|displaymath|math|array|tikzpicture|pspicture|picture|filecontents|comment|IEEEeqnarray|subequations|CCSXML|asy"
WORD = re.compile(r"[^\W\d_]{3,}")


def read(path):
    data = path.read_bytes()
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("cp1252", "replace")


def strip_comments(s):
    return re.sub(r"(?<!\\)((?:\\\\)*)%.*", r"\1", s)


def source_text(src):
    """The words of a paper's LaTeX, found without the converter: roughly what a reader sees outside formulas."""
    files = {str(p.relative_to(src)): p for p in src.rglob("*") if p.is_file() and p.suffix.lower() in (".tex", ".ltx", ".latex", ".bbl", ".txt", "")}
    mains = [n for n, p in files.items() if p.suffix != ".bbl" and re.search(r"\\document(class|style)", strip_comments(read(p))) and "\\begin{document}" in read(p)]
    if not mains:
        return ""
    # The converter's choice isn't asked for: the biggest one, inputs counted.
    seen = set()

    def load(name, depth=0):
        for n in (name, name + ".tex", name + ".bbl", name + ".ltx"):
            n = os.path.normpath(n)
            if n in files and n not in seen and depth < 10:
                seen.add(n)
                s = strip_comments(read(files[n])).split("\\endinput")[0]
                return re.sub(r"\\(?:input|include|subfile)\s*(?:\{([^{}]*)\}|([\w./-]+))", lambda m: load((m[1] or m[2] or "").strip(), depth + 1), s)
        return ""

    texts = []
    for m in mains:
        seen.clear()
        texts.append((load(m), m))
    s, main = max(texts, key=lambda t: len(t[0]))
    s = s.split("\\begin{document}", 1)[-1].split("\\end{document}")[0]
    head = " ".join(re.findall(r"\\(?:title|author|affiliation|address)\s*(?:\[[^\]]*\])?\s*\{((?:[^{}]|\{[^{}]*\})*)\}", texts[0][0].split("\\begin{document}")[0]))
    s = head + "\n" + s
    if "\\bibliography" in s and "thebibliography" not in s:
        bbl = Path(main).with_suffix(".bbl")
        s += "\n" + load(str(bbl))
    s = re.sub(r"\\begin\{(" + DROP_ENVS + r")\*?\}.*?\\end\{\1\*?\}", " ", s, flags=re.S)
    s = re.sub(r"\\(?:re)?newcommand\b[^\n]*|\\def\b[^\n]*|\\DeclareMathOperator[^\n]*", " ", s)
    s = re.sub(r"\\iffalse.*?\\fi\b", " ", s, flags=re.S)
    s = re.sub(r"(?<!\\)\$\$.*?\$\$|\\\[.*?\\\]|\\\(.*?\\\)", " ", s, flags=re.S)
    s = re.sub(r"(?<!\\)\$(?:\\.|[^$\\])*\$", " ", s, flags=re.S)
    s = re.sub(r"\\(?:label|[A-Za-z]*ref|[A-Za-z]*cite[A-Za-z]*|bibitem|bibliography|bibliographystyle|includegraphics|vspace|hspace|begin|end|url|href|input|include|setlength|setcounter|usepackage|epsfig|pagestyle|thispagestyle|graphicspath|bibinfo|natexlab|color|textcolor|definecolor|resizebox|cline|cmidrule|fontsize|bibfield|Eprint|href@noop|newtheorem|theoremstyle)\*?\s*(?:\[[^\]]*\]|\([^)]*\))*\s*(?:\{[^{}]*\})?", " ", s)
    s = re.sub(r"\\(?:[`'^\"~=.]\s*|[uvHtcdbrk](?:\s+|(?=\{)))\{?\\?([A-Za-z])\}?", r"\1", s)
    s = re.sub(r"\\(?:ss|ae|oe|aa|o|l|i|j)\b\s*", "x", s)
    s = re.sub(r"\[[^\]\n]{0,60}=[^\]\n]{0,120}\]", " ", s)
    s = re.sub(r"\\[A-Za-z@]+\*?", " ", s)
    s = re.sub(r"\\-|[{}]", "", s)
    return s


def plain(s):
    """Letters without accents, so that both sides agree on them."""
    import unicodedata

    s = s.replace("\u00ad", "").replace("ı", "i")
    return "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c))


def bag(s):
    return collections.Counter(w.lower() for w in WORD.findall(plain(s)))


def survival(src, pdf):
    want = bag(source_text(src))
    text = subprocess.run(["pdftotext", str(pdf), "-"], capture_output=True, timeout=120).stdout.decode("utf-8", "replace")
    have = bag(re.sub(r"(\w)[-\u2010]\n\s*(\w)", r"\1\2", text)) | bag(text)
    total = sum(want.values())
    lost = want - have
    return (1 - sum(lost.values()) / total if total else 0.0), total, lost


def pages(pdf):
    r = subprocess.run(["pdfinfo", str(pdf)], capture_output=True, text=True, timeout=60)
    m = re.search(r"Pages:\s+(\d+)", r.stdout)
    return int(m[1]) if m else 0


def misplaced(pdf):
    """How many words stand on another one, by more than half of the lower one's height, and how many off
    the page. Indices above each other count too, so only words of three letters are looked at."""
    r = subprocess.run(["pdftotext", "-bbox-layout", str(pdf), "-"], capture_output=True, timeout=120)
    over = off = 0
    for page in r.stdout.decode("utf-8", "replace").split("<page ")[1:]:
        width, height = map(float, re.match(r'width="([\d.]+)" height="([\d.]+)"', page).groups())
        words = re.findall(r'<word xMin="(\S+)" yMin="(\S+)" xMax="(\S+)" yMax="(\S+)">(.*?)</word>', page)
        boxes = sorted([float(y), float(x), float(y2), float(x2)] for x, y, x2, y2, w in words if WORD.search(html.unescape(w)))
        off += sum(x < -1 or y < -1 or x2 > width + 1 or y2 > height + 1 for y, x, y2, x2 in boxes)
        for i, (y, x, y2, x2) in enumerate(boxes):
            for v, u, v2, u2 in boxes[i + 1 :]:
                if v >= y2:
                    break
                if min(y2, v2) - v > min(y2 - y, v2 - v) / 2 and min(x2, u2) - max(x, u) > 1:
                    over += 1
                    break
    return over, off


def sticking_out(file, out):
    """How many lines go past the sides of their column by more than 10pt. What is as wide as two columns is
    hidden in a copy, which keeps its place."""
    main = file.read_text()
    paper = re.search(r"^#show: paper(\.with\(\n.*?^\))?", main, re.M | re.S)
    if not paper:
        return 0
    given = dict(re.findall(r"^  (margin|columns|column-gap): (.*),$", paper[0], re.M))
    sides = {k: 72 * float(v) for k, v in re.findall(r"(\w+): ([\d.]+)in", given.get("margin", "left: 1.1in, right: 1.1in, top: 1in, bottom: 1in"))}
    copy = file.with_name("columns.typ")
    hide = "#show figure.where(scope: \"parent\"): hide\n#show place.where(scope: \"parent\"): hide\n"
    # A title page can't be hidden, a title above the columns can.
    copy.write_text(main[: paper.start()] + hide + main[paper.start() :].replace("  title-page: true,\n", "", 1))
    pdf = out / "columns.pdf"
    subprocess.run(["typst", "compile", "--ignore-system-fonts", "--root", str(out), str(copy), str(pdf)], capture_output=True, timeout=180)
    if not pdf.exists():
        return 0
    r = subprocess.run(["pdftotext", "-bbox", str(pdf), "-"], capture_output=True, timeout=120)
    n = 0
    for page in r.stdout.decode("utf-8", "replace").split("<page ")[1:]:
        width, height = map(float, re.match(r'width="([\d.]+)" height="([\d.]+)"', page).groups())
        left, right = sides["left"], width - sides["right"]
        edges = [right + 10]
        if given.get("columns") == "2":
            gap = 72 * float(given.get("column-gap", "0.28in")[:-2])
            edges.append((left + right - gap) / 2 + min(10, gap - 1))
        found = set()
        for x, y, x2, y2 in re.findall(r'<word xMin="(\S+)" yMin="(\S+)" xMax="(\S+)" yMax="(\S+)">', page):
            x, x2, y = float(x), float(x2), (float(y) + float(y2)) / 2
            if sides["top"] < y < height - sides["bottom"]:
                found |= {(e, round(y / 6)) for e in edges if x < e < x2}
                if x < left - 10:
                    found.add((0, round(y / 6)))
                if x >= right + 10:
                    found.add((edges[0], round(y / 6)))
        n += len(found)
    return n


def one(corpus, half, pid, tool):
    src = corpus / "src" / pid
    out = corpus / "out" / half / pid
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir(parents=True)
    r = {"id": pid, "converts": 0, "compiles": 0, "ms": 0, "errors": 0, "words": 0, "kept": 0.0, "refs": 0, "cites": 0, "marked": 0, "pages": 0, "over": 0, "off": 0, "out": 0}
    t = time.monotonic()
    try:
        p = subprocess.run([tool, str(src), str(out)], capture_output=True, text=True, timeout=120)
        info = json.loads(p.stdout) if p.stdout.strip() else {"ok": False, "ms": 0, "error": f"exit {p.returncode}"}
    except subprocess.TimeoutExpired:
        info = {"ok": False, "ms": 120000, "error": "timeout"}
    r["ms"] = info["ms"] or int((time.monotonic() - t) * 1000)
    if not info["ok"]:
        r["why"] = info.get("error", "")
        return r
    r["converts"] = 1
    notes = info["notes"]
    r["refs"], r["cites"] = notes.get("reference", 0), notes.get("citation", 0)
    file = out / info["main"]
    main = file.read_text()
    text = "".join(p.read_text() for p in out.rglob("*.typ") if p.name != "template.typ")
    r["marked"] = text.count("unconverted(") - r["refs"] - r["cites"]
    pdf = out / "out.pdf"
    try:
        c = subprocess.run(["typst", "compile", "--ignore-system-fonts", "--root", str(out), str(file), str(pdf)], capture_output=True, text=True, timeout=180)
        err = c.stderr
    except subprocess.TimeoutExpired:
        err = "error: timeout"
    (out / "typst.log").write_text(err)
    r["errors"] = len(re.findall(r"^error", err, re.M))
    if r["errors"] == 0 and pdf.exists():
        r["compiles"] = 1
        r["pages"] = pages(pdf)
        r["over"], r["off"] = misplaced(pdf)
        r["out"] = sticking_out(file, out)
        # Words are counted in a copy without hyphenation, which would break them.
        flat = file.with_name("words.typ")
        flat.write_text(main.replace("\n\n", "\n#set text(hyphenate: false)\n\n", 1))
        subprocess.run(["typst", "compile", "--ignore-system-fonts", "--root", str(out), str(flat), str(out / "words.pdf")], capture_output=True, timeout=180)
        words = out / "words.pdf"
        # The patterns that find the words can take very long on odd input.
        signal.alarm(60)
        try:
            r["kept"], r["words"], lost = survival(src, words if words.exists() else pdf)
        except TimeoutError:
            r["why"], lost = "its words took too long to count", {}
        finally:
            signal.alarm(0)
        (out / "lost.txt").write_text("\n".join(f"{n}\t{w}" for w, n in sorted(lost.items(), key=lambda x: -x[1])))
    else:
        r["why"] = next((l for l in err.splitlines() if l.startswith("error")), "")
    return r


def too_long(*_):
    raise TimeoutError


def main():
    signal.signal(signal.SIGALRM, too_long)
    corpus, ids, half, tool = Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
    only = set(sys.argv[5:])
    rows = [l.split("\t") for l in Path(ids).read_text().splitlines() if l.strip() and not l.startswith("#")]
    # A table still being fetched has no set column; the rule gives it.
    rows = [(x[2], x[1]) for x in rows if fetch.split(int(x[0]), x[1]) == half]
    results = []
    for pid, cat in rows:
        if only and pid not in only:
            continue
        r = one(corpus, half, pid, tool)
        r["cat"] = cat
        results.append(r)
        print(f"{pid:14} {cat:20} conv {r['converts']} comp {r['compiles']} err {r['errors']:3} {r['ms']:6} ms  kept {r['kept']:.3f} of {r['words']:6}  refs {r['refs']:3} cites {r['cites']:3} marked {r['marked']:3} pages {r['pages']:3} over {r['over']:3} off {r['off']:3} out {r['out']:3}  {r.get('why', '')[:90]}", flush=True)
    if not results:
        return
    if not only:
        keys = ["id", "cat", "converts", "compiles", "errors", "ms", "words", "kept", "refs", "cites", "marked", "pages", "over", "off", "out"]
        lines = ["\t".join(keys)] + ["\t".join(f"{r[k]:.4f}" if k == "kept" else str(r[k]) for k in keys) for r in results]
        (corpus / "out" / half / "results.tsv").write_text("\n".join(lines) + "\n")
    n = len(results)
    good = [r for r in results if r["compiles"]]
    print(f"\n{half}: {n} papers; converted {sum(r['converts'] for r in results)}; compiled {len(good)}")
    if good:
        k = sorted(r["kept"] for r in good)
        print(f"text kept: median {statistics.median(k):.3f}, lowest {k[0]:.3f}, 10th percentile {k[len(k) // 10]:.3f}")
        print(f"unresolved references {sum(r['refs'] for r in good)}, citations {sum(r['cites'] for r in good)}, marked leftovers {sum(r['marked'] for r in good)} in {sum(r['marked'] > 0 for r in good)} papers")
        print(f"words over others {sum(r['over'] for r in good)} in {sum(r['over'] > 0 for r in good)} papers, off the page {sum(r['off'] for r in good)} in {sum(r['off'] > 0 for r in good)}")
        print(f"lines out of their column {sum(r['out'] for r in good)} in {sum(r['out'] > 0 for r in good)} papers")
    ms = sorted(r["ms"] for r in results)
    print(f"time: median {statistics.median(ms):.0f} ms, longest {ms[-1]} ms")


if __name__ == "__main__":
    main()
