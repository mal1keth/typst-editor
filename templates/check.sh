#!/usr/bin/env bash
# Check every public template.
#
#   bash templates/check.sh
#
# 1. Every <slug>/lib.typ is identical to _shared/lib.typ (sync-lib.sh --check).
# 2. _shared/test.typ compiles (its asserts test the helpers).
# 3. Every <slug>/template.json is valid and every <slug>/main.typ (or the
#    file named by mainFile) compiles with only the app's fonts: the fonts
#    built into Typst plus the files in apps/web/public/fonts/typst, system
#    fonts ignored.
# 4. No compile prints a warning (this catches unknown fonts), and every PDF
#    uses only the four New Computer Modern text faces (NewCM10 Regular, Bold,
#    Italic, Bold Italic). Typst does not warn when a glyph is missing from the
#    chosen font; it falls back to another font instead, so any other font in
#    the PDF means a missing glyph (or a font the browser does not have).
# 5. No template (nor _shared) imports a package ("@preview/..." or any "@namespace/").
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

# compile <root> <input> <output>: compile with the app's fonts only; fail on
# a compile error or any warning.
compile() {
  local root="$1" input="$2" output="$3" log
  log="$(typst compile --root "$root" --font-path "$font_dir" --ignore-system-fonts \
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

# check_fonts <pdf> <label>: every font embedded in the PDF is a New Computer
# Modern text face. PDF font names look like "ABCDEF+NewCM10-Bold", the
# composite font adding "-Identity-H".
check_fonts() {
  local pdf="$1" label="$2" fonts other
  fonts="$(LC_ALL=C grep -a -o '/BaseFont */[A-Za-z0-9+_-]*' "$pdf" | sed 's|^/BaseFont */||' | sort -u)"
  if [ -z "$fonts" ]; then
    fail "$label: no fonts found in the PDF"
    return
  fi
  other="$(grep -Ev '^[A-Z]{6}\+NewCM10-(Regular|Bold|Italic|BoldItalic)(-Identity-H)?$' <<<"$fonts" || true)"
  if [ -n "$other" ]; then
    fail "$label: uses fonts other than New Computer Modern (a glyph is missing from it, or another font is named):"
    printf '  %s\n' $other >&2
  fi
}

# 1. Shared helper copies.
if ! bash "$templates_dir/sync-lib.sh" --check; then
  fail "lib.typ copies differ from templates/_shared/lib.typ"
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

  # Validate template.json; prints the main file name on success.
  main_file="$(node -e '
    const fs = require("fs");
    const file = process.argv[1];
    const errors = [];
    let t;
    try { t = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (e) { console.error("invalid JSON: " + e.message); process.exit(1); }
    if (typeof t.name !== "string" || t.name.trim() === "") errors.push("name must be a non-empty string");
    if (!["accounting", "legal", "internal"].includes(t.category)) errors.push("category must be accounting, legal or internal");
    if (typeof t.description !== "string" || t.description.trim() === "") errors.push("description must be a non-empty string");
    else if ([...t.description].length > 90) errors.push("description is " + [...t.description].length + " characters (max 90)");
    if (typeof t.order !== "number" || !Number.isFinite(t.order)) errors.push("order must be a number");
    if (typeof t.updated !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(t.updated)) errors.push("updated must be YYYY-MM");
    if (t.mainFile !== undefined && (typeof t.mainFile !== "string" || t.mainFile === "")) errors.push("mainFile must be a non-empty string when set");
    if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
    process.stdout.write(t.mainFile || "main.typ");
  ' "$json" 2>&1)"
  if [ $? -ne 0 ]; then
    fail "templates/$slug/template.json:"
    printf '%s\n' "$main_file" | sed 's/^/  /' >&2
    continue
  fi

  if [ ! -f "$dir/$main_file" ]; then
    fail "templates/$slug/$main_file does not exist"
    continue
  fi

  if grep -rqE --include='*.typ' '"@[A-Za-z0-9_-]+/' "$dir"; then
    fail "templates/$slug imports a package (\"@preview/...\"); templates must work offline"
    continue
  fi

  pdf="$out_dir/$slug.pdf"
  if compile "$dir" "$dir/$main_file" "$pdf"; then
    before=$failures
    check_fonts "$pdf" "templates/$slug"
    [ $failures -eq $before ] && echo "ok   $slug"
  fi
done

if [ $count -eq 0 ]; then
  echo "note: no templates found (no templates/<slug>/template.json)"
fi

if [ $failures -ne 0 ]; then
  echo "$failures check(s) failed" >&2
  exit 1
fi
[ -n "${CHECK_OUT:-}" ] && echo "PDFs in $out_dir"
echo "all checks passed"
