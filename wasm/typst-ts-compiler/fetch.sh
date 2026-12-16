#!/usr/bin/env bash
# Download the pinned compiler release into wasm/dist/typst-ts-web-compiler, verified by sha256.
# Env: RELEASE_FILE (pin file), OUT_DIR, TYPST_COMPILER_URL (override of url; file:// allowed).
# Exit: 0 fetched, 1 download/verification failure, 2 nothing usable is pinned.
set -euo pipefail
SCRIPT_NAME=fetch.sh

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
. "$HERE/lib/paths.sh"

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1; else sha256sum "$1" | cut -d' ' -f1; fi
}

RELEASE_FILE="${RELEASE_FILE:-$HERE/RELEASE}"
OUT_DIR="$(abs_path "${OUT_DIR:-$ROOT/wasm/dist/typst-ts-web-compiler}")"
refuse_dangerous OUT_DIR "$OUT_DIR" || exit 1

tag="" asset="" url="" sha256=""
if [ ! -f "$RELEASE_FILE" ]; then
  echo "fetch.sh: pin file $RELEASE_FILE not found" >&2
  exit 2
fi
# Parse key=value lines (no sourcing of arbitrary code).
while IFS='=' read -r k v || [ -n "$k" ]; do
  case "$k" in
    tag) tag="$v" ;;
    asset) asset="$v" ;;
    url) url="$v" ;;
    sha256) sha256="$v" ;;
  esac
done < "$RELEASE_FILE"

if [ -z "$sha256" ]; then
  echo "fetch.sh: no published release pinned (sha256 empty); build it with wasm/typst-ts-compiler/build.sh" >&2
  exit 2
fi

patch_sha="$(sha256_of "$HERE/jump.patch")"
if [ "$tag" != "typst-ts-compiler-${patch_sha:0:12}" ]; then
  echo "fetch.sh: pin $tag is for another patch (current: typst-ts-compiler-${patch_sha:0:12}); build with wasm/typst-ts-compiler/build.sh" >&2
  exit 2
fi

url="${TYPST_COMPILER_URL:-$url}"
if [ -z "$url" ]; then
  echo "fetch.sh: no url in $RELEASE_FILE" >&2
  exit 2
fi

mkdir -p "$(dirname "$OUT_DIR")"
WORK="$(mktemp -d "$(dirname "$OUT_DIR")/.fetch.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

if ! curl -fsSL "$url" -o "$WORK/asset.tar.gz"; then
  echo "fetch.sh: download failed: $url" >&2
  exit 1
fi
got="$(sha256_of "$WORK/asset.tar.gz")"
if [ "$got" != "$sha256" ]; then
  echo "fetch.sh: sha256 mismatch for $url (expected $sha256, got $got)" >&2
  exit 1
fi

mkdir "$WORK/x"
if ! tar -xzf "$WORK/asset.tar.gz" -C "$WORK/x"; then
  echo "fetch.sh: cannot extract $asset" >&2
  exit 1
fi
PKG="$WORK/x/typst-ts-web-compiler"
if [ ! -f "$PKG/BUILD_INFO.json" ] || [ ! -d "$PKG/pkg" ]; then
  echo "fetch.sh: archive lacks typst-ts-web-compiler/{BUILD_INFO.json,pkg}" >&2
  exit 1
fi
built_sha="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).patchSha256))' "$PKG/BUILD_INFO.json")"
if [ "$built_sha" != "$patch_sha" ]; then
  echo "fetch.sh: archive was built from another patch ($built_sha, current $patch_sha)" >&2
  exit 1
fi

# Replace OUT_DIR (same filesystem: WORK is a sibling).
rm -rf "$OUT_DIR"
mv "$PKG" "$OUT_DIR"
echo "fetched: $OUT_DIR ($tag)"
