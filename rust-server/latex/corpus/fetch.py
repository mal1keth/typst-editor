#!/usr/bin/env python3
"""Picks the arXiv test papers by a fixed rule and downloads them. See corpus/README.md.

usage: python3 -I fetch.py <corpus dir> <ids.tsv>

One connection, at least WAIT seconds between requests, and it stops at the first refusal.
What is already on disk is not fetched again, so a stopped run can be continued.
"""
import gzip, hashlib, http.client, io, os, re, shutil, sys, tarfile, time
import urllib.parse
import zlib

HOST = "export.arxiv.org"
AGENT = "latex-import-corpus/1.0"
WAIT = 15.0
MAX_ARCHIVE = 60 << 20    # a larger e-print is passed over
MAX_UNPACKED = 200 << 20
MAX_FILES = 2000

CATEGORIES = """math.AG math.PR math.NA math.CO math.AP
hep-th hep-ex astro-ph.CO cond-mat.mes-hall quant-ph gr-qc
cs.LG cs.CL cs.CV cs.DS cs.PL
stat.ME stat.ML stat.AP
q-bio.PE q-bio.NC q-bio.QM
econ.EM econ.TH econ.GN""".split()
# Four bands of years; econ opened later, so it has its own.
BANDS = [(2009, 2012), (2013, 2016), (2017, 2020), (2021, 2025)]
ECON_BANDS = [(2018, 2019), (2020, 2021), (2022, 2023), (2024, 2025)]
DEV_PER_BAND = 15         # of 25; the rest of the band is held out

last = 0.0


class Refused(Exception):
    pass


def get(path):
    """GET, one connection at a time, spaced out. Follows same-host redirects; None for a 404.

    Anything else that isn't a 200, a dropped connection included, counts as a refusal and stops the run.
    """
    global last
    for _ in range(5):
        time.sleep(max(0.0, last + WAIT - time.monotonic()))
        conn = http.client.HTTPSConnection(HOST, timeout=90)
        try:
            conn.request("GET", path, headers={"User-Agent": AGENT})
            r = conn.getresponse()
            body = r.read(MAX_ARCHIVE + 1)
        except (http.client.HTTPException, OSError) as e:
            raise Refused(f"{type(e).__name__} for {path}")
        finally:
            conn.close()
            last = time.monotonic()
        if r.status in (301, 302, 307, 308):
            to = urllib.parse.urlsplit(r.getheader("Location"))
            if to.netloc not in ("", HOST):
                raise Refused(f"redirect to another host for {path}")
            path = to.path + ("?" + to.query if to.query else "")
            continue
        if r.status == 404:
            return None
        if r.status != 200:
            raise Refused(f"HTTP {r.status} for {path}; Retry-After: {r.getheader('Retry-After')}")
        return body
    raise Refused(f"too many redirects for {path}")


def seeded(text, n):
    return int.from_bytes(hashlib.sha256(text.encode()).digest()[:8], "big") % n


def split(band, cat):
    """dev or held. Fixed by the slot, so it is known before any paper is fetched or opened."""
    order = sorted(CATEGORIES, key=lambda c: hashlib.sha256(f"{band}|{c}".encode()).hexdigest())
    return "dev" if cat in order[:DEV_PER_BAND] else "held"


def candidates(cat, lo, hi):
    """The first papers submitted after a day fixed by (category, band), oldest first."""
    pick = seeded(f"{cat}|{lo}", (hi - lo + 1) * 12)
    year, month = lo + pick // 12, pick % 12 + 1
    end_year, end_month = (year, month + 1) if month < 12 else (year + 1, 1)
    q = f"cat:{cat} AND submittedDate:[{year}{month:02}100000 TO {end_year}{end_month:02}100000]"
    path = "/api/query?" + urllib.parse.urlencode(
        {"search_query": q, "sortBy": "submittedDate", "sortOrder": "ascending", "max_results": 40})
    feed = (get(path) or b"").decode("utf-8", "replace")
    for entry in re.findall(r"<entry>(.*?)</entry>", feed, re.S):
        m = re.search(r"<id>https?://arxiv\.org/abs/([^<\s]+)</id>", entry)
        primary = re.search(r'primary_category[^>]*term="([^"]+)"', entry)
        if m and primary and primary.group(1) == cat:
            yield m.group(1)


def safe(name):
    parts = name.split("/")
    return name and not name.startswith("/") and "\\" not in name and "\0" not in name \
        and not any(p in ("", ".", "..") for p in parts) and len(name) < 500


def unpack(raw):
    """The e-print's files as {path: bytes}, or None when it is not LaTeX source."""
    if raw[:4] == b"%PDF":
        return None
    try:
        with gzip.GzipFile(fileobj=io.BytesIO(raw)) as g:
            raw = g.read(MAX_UNPACKED + 1)
    except (EOFError, zlib.error):
        return None
    except OSError:
        pass
    if len(raw) > MAX_UNPACKED:
        return None
    files = {}
    left = MAX_UNPACKED
    try:
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as t:
            for m in t:
                name = re.sub(r"^(\./)+", "", m.name)
                if not m.isreg():
                    continue
                # The size is the archive's own word: a sparse file can claim any.
                left -= m.size
                if not safe(name) or len(files) >= MAX_FILES or left < 0:
                    return None
                files[name] = t.extractfile(m).read()
    except tarfile.TarError:
        files = {"main.tex": raw}
    tex = [d for n, d in files.items() if n.lower().endswith(".tex")]
    return files if any(b"\\documentclass" in d for d in tex) else None


def main():
    root, table = sys.argv[1], sys.argv[2]
    rows = {}
    for known in (table, table + ".part"):
        for line in open(known) if os.path.exists(known) else []:
            if not line.startswith("#"):
                band, cat, pid = line.split("\t")[:3]
                rows[(int(band), cat)] = pid.strip()
    for band in range(4):
        for cat in CATEGORIES:
            if (band, cat) in rows:
                continue
            lo, hi = (ECON_BANDS if cat.startswith("econ") else BANDS)[band]
            for pid in candidates(cat, lo, hi):
                raw = get(f"/e-print/{pid}")
                files = unpack(raw) if raw and len(raw) <= MAX_ARCHIVE else None
                if files is None:
                    print("  passed over", pid, flush=True)
                    continue
                key = pid.replace("/", "_")
                dest = os.path.join(root, "src", key)
                os.makedirs(dest, exist_ok=False)
                try:
                    for name, data in files.items():
                        p = os.path.join(dest, name)
                        os.makedirs(os.path.dirname(p), exist_ok=True)
                        with open(p, "xb") as f:
                            f.write(data)
                except OSError as e:
                    # A file and a folder of one name, or a name the disk doesn't take.
                    shutil.rmtree(dest)
                    print("  passed over", pid, e.strerror, flush=True)
                    continue
                rows[(band, cat)] = pid
                print(band, cat, pid, flush=True)
                with open(table + ".part", "a") as f:
                    f.write(f"{band}\t{cat}\t{pid}\n")
                break
            else:
                print("NONE for", band, cat, flush=True)
    out = ["# band\tcategory\tid\tset"]
    for band in range(4):
        out += [f"{band}\t{cat}\t{rows[(band, cat)]}\t{split(band, cat)}" for cat in CATEGORIES if (band, cat) in rows]
    with open(table, "w") as f:
        f.write("\n".join(out) + "\n")
    print("done", len(rows), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Refused as e:
        print("STOPPED:", e, flush=True)
        sys.exit(3)
