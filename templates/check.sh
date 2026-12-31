#!/usr/bin/env bash
# Check every public template.
#
#   bash templates/check.sh
#
# 1. Every <slug>/lib.typ is identical to _shared/lib.typ, and only templates
#    that import it have one (sync-lib.sh --check).
# 2. _shared/test.typ compiles (its asserts test the helpers).
# 3. Every <slug>/template.json is valid and every <slug>/main.typ (or the
#    file named by mainFile) compiles with only the app's fonts: the fonts
#    built into Typst plus the files in apps/web/public/fonts/typst, system
#    fonts ignored.
# 4. No compile prints a warning (this catches unknown fonts), and every PDF
#    uses only allowed fonts. Without "fonts" in template.json: only the four
#    New Computer Modern text faces (NewCM10 Regular, Bold, Italic, Bold
#    Italic) and no math faces. With "fonts" (from "Noto Sans", "Libertinus
#    Serif", "New Computer Modern", "DejaVu Sans Mono"): the list replaces that
#    default, so only the listed families' Regular/Bold/Italic/BoldItalic faces
#    (DejaVu: regular, bold, oblique, bold oblique) plus the three math faces
#    NewCMMath-Regular, -Book and -Bold. Semibold faces are not allowed by this
#    rule. Typst does not warn when a glyph is missing from the chosen font; it
#    falls back to another font instead, so any other font in the PDF means a
#    missing glyph (or a font the browser does not have).
# 5. No template (nor _shared) imports a package ("@preview/..." or any "@namespace/").
# 6. No template .typ file contains "gradient." (the editor preview paints
#    gradients black; draw stepped solid bands instead, D-029).
# 7. On Linux every compile runs within the memory the server gives Typst for a
#    thumbnail (MAX_MEMORY_BYTES in rust-server/src/thumbnails/render.rs), and a
#    document that never stops growing ends there, with the words the server
#    looks for (D-562).
#
# Exits non-zero if anything fails. Set CHECK_OUT=<dir> to keep the PDFs.
set -uo pipefail

templates_dir="$(cd "$(dirname "$0")" && pwd)"
repo_root="$(cd "$templates_dir/.." && pwd)"
font_dir="$repo_root/apps/web/public/fonts/typst"

if ! command -v typst >/dev/null 2>&1; then
  echo "FAIL typst CLI not found on PATH" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "FAIL node not found on PATH (used to validate template.json)" >&2
  exit 1
fi

if [ -n "${CHECK_OUT:-}" ]; then
  out_dir="$CHECK_OUT"
  mkdir -p "$out_dir"
else
  out_dir="$(mktemp -d)"
  trap 'rm -rf "$out_dir"' EXIT
fi

failures=0
fail() {
  echo "FAIL $*" >&2
  failures=$((failures + 1))
}

# within_limit <command...>: with the server's memory limit, which macOS doesn't have.
memory_kb=$((1024 * 1024))
within_limit() {
  (
    if [ "$(uname)" = Linux ]; then ulimit -c 0 -v "$memory_kb" || exit 1; fi
    exec "$@"
  )
}

# compile <root> <input> <output>: compile with the app's fonts only; fail on
# a compile error or any warning.
compile() {
  local root="$1" input="$2" output="$3" log
  log="$(within_limit typst compile --root "$root" --font-path "$font_dir" --ignore-system-fonts \
    "$input" "$output" 2>&1)"
  local code=$?
  if [ $code -ne 0 ]; then
    fail "${input#"$repo_root"/} does not compile:"
    echo "$log" >&2
    return 1
  fi
  if grep -q "warning" <<<"$log"; then
    fail "${input#"$repo_root"/} compiles with warnings:"
    echo "$log" >&2
    return 1
  fi
  return 0
}

# font_regex <family>...: the PDF font name alternatives for the given
# families, in the form used inside check_fonts' pattern.
font_regex() {
  local f out="NewCMMath-(Regular|Book|Bold)"
  for f in "$@"; do
    case "$f" in
      "New Computer Modern") out="$out|NewCM10-(Regular|Bold|Italic|BoldItalic)" ;;
      "Noto Sans") out="$out|NotoSans-(Regular|Bold|Italic|BoldItalic)" ;;
      "Libertinus Serif") out="$out|LibertinusSerif-(Regular|Bold|Italic|BoldItalic)" ;;
      "DejaVu Sans Mono") out="$out|DejaVuSansMono(-Bold|-Oblique|-BoldOblique)?" ;;
    esac
  done
  printf '%s' "$out"
}

# check_fonts <pdf> <label> [<alternatives>]: every font embedded in the PDF is
# an allowed face. Without <alternatives> (no "fonts" in template.json) only the
# four NewCM10 text faces (Regular, Bold, Italic, BoldItalic) are allowed, and
# no math faces. With <alternatives> (from font_regex) that default is replaced:
# only the listed families' Regular/Bold/Italic/BoldItalic faces (DejaVu:
# regular, bold, oblique, bold oblique) plus the three math faces
# NewCMMath-(Regular|Book|Bold); semibold faces are not allowed. PDF font names
# look like "ABCDEF+NewCM10-Bold", the composite font adding "-Identity-H".
check_fonts() {
  local pdf="$1" label="$2" allowed="${3:-}" fonts other
  fonts="$(LC_ALL=C grep -a -o '/BaseFont */[A-Za-z0-9+_-]*' "$pdf" | sed 's|^/BaseFont */||' | sort -u)"
  if [ -z "$fonts" ]; then
    fail "$label: no fonts found in the PDF"
    return
  fi
  if [ -z "$allowed" ]; then
    allowed="NewCM10-(Regular|Bold|Italic|BoldItalic)"
  fi
  other="$(grep -Ev "^[A-Z]{6}\+($allowed)(-Identity-H)?\$" <<<"$fonts" || true)"
  if [ -n "$other" ]; then
    fail "$label: uses fonts outside the allowed set (a glyph is missing from the font, or another font is named):"
    printf '  %s\n' $other >&2
  fi
}

# 1. Shared helper copies.
if ! bash "$templates_dir/sync-lib.sh" --check; then
  fail "lib.typ copies differ from templates/_shared/lib.typ, or a template has one it does not import"
fi

# 2. Helper tests (the file also renders the drawn marks, so its fonts are
#    checked too) and the package guard for _shared.
if grep -rqE --include='*.typ' '"@[A-Za-z0-9_-]+/' "$templates_dir/_shared"; then
  fail "templates/_shared imports a package (\"@preview/...\"); templates must work offline"
fi
if compile "$templates_dir/_shared" "$templates_dir/_shared/test.typ" "$out_dir/_shared-test.pdf"; then
  before=$failures
  check_fonts "$out_dir/_shared-test.pdf" "templates/_shared/test.typ"
  [ $failures -eq $before ] && echo "ok   _shared/test.typ"
fi

# 3-5. Templates.
count=0
for json in "$templates_dir"/*/template.json; do
  [ -e "$json" ] || continue
  dir="$(dirname "$json")"
  slug="$(basename "$dir")"
  case "$slug" in _*) continue ;; esac
  count=$((count + 1))

  # Validate template.json; prints the main file name on success, then the
  # "fonts" families (one per line) when the template lists any.
  validated="$(node -e '
    const fs = require("fs");
    const file = process.argv[1];
    const errors = [];
    let t;
    try { t = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (e) { console.error("invalid JSON: " + e.message); process.exit(1); }
    if (typeof t.name !== "string" || t.name.trim() === "") errors.push("name must be a non-empty string");
    if (!["accounting", "legal", "internal", "personal"].includes(t.category)) errors.push("category must be accounting, legal, internal or personal");
    if (typeof t.description !== "string" || t.description.trim() === "") errors.push("description must be a non-empty string");
    else if ([...t.description].length > 90) errors.push("description is " + [...t.description].length + " characters (max 90)");
    if (typeof t.order !== "number" || !Number.isFinite(t.order)) errors.push("order must be a number");
    if (typeof t.updated !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(t.updated)) errors.push("updated must be YYYY-MM");
    if (t.mainFile !== undefined && (typeof t.mainFile !== "string" || t.mainFile === "")) errors.push("mainFile must be a non-empty string when set");
    if (t.fonts !== undefined) {
      const allowed = ["Noto Sans", "Libertinus Serif", "New Computer Modern", "DejaVu Sans Mono"];
      if (!Array.isArray(t.fonts) || t.fonts.length === 0) errors.push("fonts must be a non-empty array when set");
      else {
        for (const f of t.fonts) if (!allowed.includes(f)) errors.push("fonts: " + JSON.stringify(f) + " is not one of " + allowed.join(", "));
        if (new Set(t.fonts).size !== t.fonts.length) errors.push("fonts must not repeat a family");
      }
    }
    if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
    process.stdout.write([t.mainFile || "main.typ", ...(t.fonts || [])].join("\n"));
  ' "$json" 2>&1)"
  if [ $? -ne 0 ]; then
    fail "templates/$slug/template.json:"
    printf '%s\n' "$validated" | sed 's/^/  /' >&2
    continue
  fi
  main_file="$(head -n 1 <<<"$validated")"
  font_alternatives=""
  if [ "$(wc -l <<<"$validated")" -gt 1 ]; then
    families=()
    while IFS= read -r family; do families+=("$family"); done < <(tail -n +2 <<<"$validated")
    font_alternatives="$(font_regex "${families[@]}")"
  fi

  if [ ! -f "$dir/$main_file" ]; then
    fail "templates/$slug/$main_file does not exist"
    continue
  fi

  if grep -rqE --include='*.typ' '"@[A-Za-z0-9_-]+/' "$dir"; then
    fail "templates/$slug imports a package (\"@preview/...\"); templates must work offline"
    continue
  fi

  if grep -rqF --include='*.typ' 'gradient.' "$dir"; then
    fail "templates/$slug uses a gradient; the editor preview paints gradients black (D-029)"
    continue
  fi

  pdf="$out_dir/$slug.pdf"
  if compile "$dir" "$dir/$main_file" "$pdf"; then
    before=$failures
    check_fonts "$pdf" "templates/$slug" "$font_alternatives"
    [ $failures -eq $before ] && echo "ok   $slug"
  fi
done

# 7. `body` where `it.body` was meant: each figure measures the whole document again.
if [ "$(uname)" = Linux ]; then
  growing='#let paper(body) = { show figure: it => context { let h = measure(body).height; it }; body }
#show: paper
#figure([A])
#figure([B])'
  log="$(within_limit timeout 60 typst compile - "$out_dir/growing.pdf" <<<"$growing" 2>&1)"
  code=$?
  # 134: SIGABRT.
  if [ $code -eq 134 ] && grep -q "memory allocation of " <<<"$log"; then
    echo "ok   a document that never stops growing"
  else
    fail "a document that never stops growing ended with $code instead of at the memory limit: $log"
  fi
fi

if [ $count -eq 0 ]; then
  echo "note: no templates found (no templates/<slug>/template.json)"
fi

if [ $failures -ne 0 ]; then
  echo "$failures check(s) failed" >&2
  exit 1
fi
[ -n "${CHECK_OUT:-}" ] && echo "PDFs in $out_dir"
echo "all checks passed"
