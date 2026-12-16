#!/usr/bin/env bash
# Pack the built compiler (wasm/dist/typst-ts-web-compiler) into a release tarball + sha256.
# Env: TYPST_COMPILER_OUT_DIR (built package), TYPST_COMPILER_PACK_DIR (default $RUNNER_TEMP/release, else a mktemp -d).
set -euo pipefail
SCRIPT_NAME=pack.sh

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
. "$HERE/lib/paths.sh"
. "$HERE/lib/inputs.sh"


OUT="$(abs_path "${TYPST_COMPILER_OUT_DIR:-$ROOT/wasm/dist/typst-ts-web-compiler}")"
HOME_ABS="$(abs_path "$HOME")"
refuse_protected TYPST_COMPILER_OUT_DIR "$OUT" "$ROOT" "$PWD" "$HOME_ABS" || exit 1
if [ -n "${TYPST_COMPILER_PACK_DIR:-}" ]; then
  PACK="$(abs_path "$TYPST_COMPILER_PACK_DIR")"
elif [ -n "${RUNNER_TEMP:-}" ]; then
  PACK="$(abs_path "$RUNNER_TEMP/release")"
else
  PACK="$(mktemp -d)"
fi
refuse_protected TYPST_COMPILER_PACK_DIR "$PACK" "$ROOT" "$PWD" "$HOME_ABS" "$OUT" || exit 1

if [ ! -f "$OUT/BUILD_INFO.json" ] || [ ! -d "$OUT/pkg" ]; then
  echo "pack.sh: $OUT is not a built compiler package (run build.sh first)" >&2
  exit 1
fi

inputs_sha="$(inputs_sha256 "$HERE")"
id12="${inputs_sha:0:12}"
built_sha="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).inputsSha256))' "$OUT/BUILD_INFO.json")"
if [ "$built_sha" != "$inputs_sha" ]; then
  echo "pack.sh: stale build: BUILD_INFO.json inputsSha256 ($built_sha) differs from the current inputs ($inputs_sha); rebuild" >&2
  exit 1
fi

tag="typst-ts-compiler-$id12"
asset="typst-ts-web-compiler-$id12.tar.gz"
url="https://github.com/${GITHUB_REPOSITORY:-mal1keth/typst-editor}/releases/download/$tag/$asset"

mkdir -p "$PACK"
# The tarball's single top directory is the basename of OUT_DIR; it must be typst-ts-web-compiler.
if [ "$(basename "$OUT")" != "typst-ts-web-compiler" ]; then
  echo "pack.sh: TYPST_COMPILER_OUT_DIR must end in /typst-ts-web-compiler (got $OUT)" >&2
  exit 1
fi
tar -czf "$PACK/$asset" -C "$(dirname "$OUT")" typst-ts-web-compiler
sha="$(sha256_file "$PACK/$asset")"
printf '%s  %s\n' "$sha" "$asset" > "$PACK/$asset.sha256"

lines="tag=$tag
asset=$asset
url=$url
sha256=$sha"
printf '%s\n' "$lines"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### RELEASE pin"
    echo
    echo "Commit these lines as wasm/typst-ts-compiler/RELEASE:"
    echo
    echo '```'
    printf '%s\n' "$lines"
    echo '```'
  } >> "$GITHUB_STEP_SUMMARY"
fi
