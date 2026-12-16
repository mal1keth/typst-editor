#!/usr/bin/env bash
# Download the pinned compiler release into wasm/dist/typst-ts-web-compiler, verified by sha256.
# Env: TYPST_COMPILER_RELEASE_FILE (pin file), TYPST_COMPILER_OUT_DIR,
#      TYPST_COMPILER_URL (override of url; file:// allowed).
# Exit: 0 fetched, 1 download/verification failure or refused output dir, 2 nothing usable is pinned.
set -euo pipefail
SCRIPT_NAME=fetch.sh

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
. "$HERE/lib/paths.sh"
. "$HERE/lib/inputs.sh"

RELEASE_FILE="${TYPST_COMPILER_RELEASE_FILE:-$HERE/RELEASE}"
OUT="$(abs_path "${TYPST_COMPILER_OUT_DIR:-$ROOT/wasm/dist/typst-ts-web-compiler}")"
refuse_protected TYPST_COMPILER_OUT_DIR "$OUT" "$ROOT" "$PWD" "$(abs_path "$HOME")" || exit 1
replaceable_dir TYPST_COMPILER_OUT_DIR "$OUT" || exit 1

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

inputs_sha="$(inputs_sha256 "$HERE")"
id12="${inputs_sha:0:12}"
if [ "$tag" != "typst-ts-compiler-$id12" ]; then
  echo "fetch.sh: pin $tag is for other build inputs (current: typst-ts-compiler-$id12); build with wasm/typst-ts-compiler/build.sh" >&2
  exit 2
fi

url="${TYPST_COMPILER_URL:-$url}"
if [ -z "$url" ]; then
  echo "fetch.sh: no url in $RELEASE_FILE" >&2
  exit 2
fi

commit=""
while IFS='=' read -r k v || [ -n "$k" ]; do
  case "$k" in
    commit) commit="$v" ;;
  esac
done < "$HERE/UPSTREAM"
if [ -z "$commit" ]; then
  echo "fetch.sh: UPSTREAM missing or incomplete" >&2
  exit 1
fi

mkdir -p "$(dirname "$OUT")"
LOCK="$OUT.lock"
WORK=""
cleanup() {
  if [ "$(cat "$LOCK/pid" 2>/dev/null || true)" = "$$" ]; then rm -rf "$LOCK"; fi
  if [ -n "$WORK" ]; then rm -rf "$WORK"; fi
}
acquire_lock "$LOCK" || exit 1
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
replaceable_dir TYPST_COMPILER_OUT_DIR "$OUT" || exit 1

WORK="$(mktemp -d "$(dirname "$OUT")/.fetch.XXXXXX")"

if ! curl -fsSL "$url" -o "$WORK/asset.tar.gz"; then
  echo "fetch.sh: download failed: $url" >&2
  exit 1
fi
got="$(sha256_file "$WORK/asset.tar.gz")"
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
info_field() {
  node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]]))' "$PKG/BUILD_INFO.json" "$1"
}
built_inputs="$(info_field inputsSha256)"
if [ "$built_inputs" != "$inputs_sha" ]; then
  echo "fetch.sh: archive was built from other inputs ($built_inputs, current $inputs_sha)" >&2
  exit 1
fi
built_commit="$(info_field upstreamCommit)"
if [ "$built_commit" != "$commit" ]; then
  echo "fetch.sh: archive was built from upstream $built_commit, expected $commit" >&2
  exit 1
fi

# Marker for stage 2: this output came from a verified fetch.
printf '{\n  "tag": "%s",\n  "sha256": "%s"\n}\n' "$tag" "$sha256" > "$PKG/FETCHED.json"

# Replace OUT (same filesystem: WORK is a sibling). Re-check right before deleting.
replaceable_dir TYPST_COMPILER_OUT_DIR "$OUT" || exit 1
rm -rf "$OUT"
mv "$PKG" "$OUT"
echo "fetched: $OUT ($tag)"
