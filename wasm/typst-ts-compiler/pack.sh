#!/usr/bin/env bash
# Pack the built compiler (wasm/dist/typst-ts-web-compiler) into a release tarball + sha256.
# Env: OUT_DIR (built package), PACK_DIR (default $RUNNER_TEMP/release, else a mktemp -d).
set -euo pipefail
SCRIPT_NAME=pack.sh

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
. "$HERE/lib/paths.sh"

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1; else sha256sum "$1" | cut -d' ' -f1; fi
}

OUT_DIR="$(abs_path "${OUT_DIR:-$ROOT/wasm/dist/typst-ts-web-compiler}")"
refuse_dangerous OUT_DIR "$OUT_DIR" || exit 1
if [ -n "${PACK_DIR:-}" ]; then
  PACK_DIR="$(abs_path "$PACK_DIR")"
elif [ -n "${RUNNER_TEMP:-}" ]; then
  PACK_DIR="$(abs_path "$RUNNER_TEMP/release")"
else
  PACK_DIR="$(mktemp -d)"
fi
refuse_dangerous PACK_DIR "$PACK_DIR" || exit 1

if [ ! -f "$OUT_DIR/BUILD_INFO.json" ] || [ ! -d "$OUT_DIR/pkg" ]; then
  echo "pack.sh: $OUT_DIR is not a built compiler package (run build.sh first)" >&2
  exit 1
fi

patch_sha="$(sha256_of "$HERE/jump.patch")"
patch12="${patch_sha:0:12}"
built_sha="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).patchSha256))' "$OUT_DIR/BUILD_INFO.json")"
if [ "$built_sha" != "$patch_sha" ]; then
  echo "pack.sh: stale build: BUILD_INFO.json patchSha256 ($built_sha) differs from jump.patch ($patch_sha); rebuild" >&2
  exit 1
fi

tag="typst-ts-compiler-$patch12"
asset="typst-ts-web-compiler-$patch12.tar.gz"
url="https://github.com/mal1keth/typst-editor/releases/download/$tag/$asset"

mkdir -p "$PACK_DIR"
# The tarball's single top directory is the basename of OUT_DIR; it must be typst-ts-web-compiler.
if [ "$(basename "$OUT_DIR")" != "typst-ts-web-compiler" ]; then
  echo "pack.sh: OUT_DIR must end in /typst-ts-web-compiler (got $OUT_DIR)" >&2
  exit 1
fi
tar -czf "$PACK_DIR/$asset" -C "$(dirname "$OUT_DIR")" typst-ts-web-compiler
sha="$(sha256_of "$PACK_DIR/$asset")"
printf '%s  %s\n' "$sha" "$asset" > "$PACK_DIR/$asset.sha256"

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
