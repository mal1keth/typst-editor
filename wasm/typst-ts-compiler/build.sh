#!/usr/bin/env bash
# Build typst.ts v0.7.0-rc2 + jump.patch into wasm/dist/typst-ts-web-compiler.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"

repo="" tag="" commit=""
if [ ! -f "$HERE/UPSTREAM" ]; then
  echo "build.sh: UPSTREAM missing or incomplete" >&2
  exit 1
fi
. "$HERE/UPSTREAM"
if [ -z "$repo" ] || [ -z "$tag" ] || [ -z "$commit" ]; then
  echo "build.sh: UPSTREAM missing or incomplete" >&2
  exit 1
fi

abspath() {
  case "$1" in
    /*) p="$1" ;;
    *) p="$PWD/$1" ;;
  esac
  while [ "${p%/}" != "$p" ]; do p="${p%/}"; done
  if [ -z "$p" ] || [ "$p" = "$HOME" ] || [ "${HOME%/}" = "$p" ]; then
    echo "build.sh: refusing path '$1' (resolves to / or \$HOME)" >&2
    exit 1
  fi
  printf '%s\n' "$p"
}
TYPST_TS_DIR="$(abspath "${TYPST_TS_DIR:-$HOME/.cache/typst-editor/typst.ts-${commit:0:7}}")"
CARGO_TARGET_DIR="$(abspath "${CARGO_TARGET_DIR:-$TYPST_TS_DIR/target}")"
export CARGO_TARGET_DIR
OUT_DIR="$(abspath "${OUT_DIR:-$ROOT/wasm/dist/typst-ts-web-compiler}")"
START=$(date +%s)

# Exclusive lock on the checkout for the whole build.
mkdir -p "$(dirname "$TYPST_TS_DIR")"
LOCK="$TYPST_TS_DIR.build-lock"
mkdir -p "$(dirname "$LOCK")"
waited=0
while ! mkerr=$(mkdir "$LOCK" 2>&1); do
  if [ ! -d "$LOCK" ]; then
    echo "build.sh: cannot create lock $LOCK: $mkerr" >&2
    exit 1
  fi
  holder=$(cat "$LOCK/pid" 2>/dev/null || true)
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
    echo "build.sh: removing stale lock of dead pid $holder" >&2
    rm -rf "$LOCK"
    continue
  fi
  if [ -z "$holder" ] && [ -n "$(find "$LOCK" -maxdepth 0 -mmin +10 2>/dev/null)" ]; then
    echo "build.sh: removing stale pid-less lock older than 10 minutes" >&2
    rm -rf "$LOCK"
    continue
  fi
  if [ $((waited % 60)) -eq 0 ]; then
    echo "build.sh: waiting for checkout lock held by pid ${holder:-?} (${waited}s)" >&2
  fi
  sleep 5
  waited=$((waited + 5))
done
echo $$ > "$LOCK/pid"
TMP_OUT="$OUT_DIR.tmp.$$"
PATCH="$(mktemp "${TMPDIR:-/tmp}/jump-patch.XXXXXX")"
release_lock() {
  if [ "$(cat "$LOCK/pid" 2>/dev/null || true)" = "$$" ]; then rm -rf "$LOCK"; fi
  rm -rf "$TMP_OUT" "$PATCH"
}
trap release_lock EXIT
trap 'exit 1' INT TERM HUP

# Snapshot the patch: the hash and the applied bytes are the same copy.
cp "$HERE/jump.patch" "$PATCH"

if [ ! -d "$TYPST_TS_DIR" ]; then
  git clone --depth 1 --branch "$tag" "$repo" "$TYPST_TS_DIR"
fi
head="$(git -C "$TYPST_TS_DIR" rev-parse HEAD)"
if [ "$head" != "$commit" ]; then
  echo "build.sh: $TYPST_TS_DIR is at $head, expected $commit" >&2
  exit 1
fi

# Pristine reset (reset drops intent-to-add entries; pkg/ is skipped by git clean).
git -C "$TYPST_TS_DIR" reset -q
git -C "$TYPST_TS_DIR" checkout -- .
git -C "$TYPST_TS_DIR" clean -fd -- packages/compiler
rm -rf "$TYPST_TS_DIR/packages/compiler/pkg"
git -C "$TYPST_TS_DIR" apply "$PATCH"

cd "$TYPST_TS_DIR/packages/compiler"
wasm-pack build --release --target web --scope myriaddreamin -- --no-default-features --features web,misc
node ../tools/wasm-debundle.mjs

for f in pkg/typst_ts_web_compiler.mjs pkg/wasm-pack-shim.mjs; do
  if [ ! -f "$f" ]; then
    echo "build.sh: expected $f after wasm-debundle.mjs, but it is missing" >&2
    exit 1
  fi
done

rm -rf "$TMP_OUT"
mkdir -p "$TMP_OUT/pkg"
for f in wasm-pack-shim.mjs wasm-pack-shim.d.mts typst_ts_web_compiler.mjs typst_ts_web_compiler.d.ts \
  typst_ts_web_compiler_bg.wasm typst_ts_web_compiler_bg.wasm.d.ts; do
  cp "pkg/$f" "$TMP_OUT/pkg/$f"
done

node - "$TYPST_TS_DIR/packages/compiler/package.json" "$TMP_OUT" "$PATCH" "$commit" <<'JS'
const fs = require("fs");
const crypto = require("crypto");
const [pkgPath, out, patch, commit] = process.argv.slice(2);
const p = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
p.name = "@typst-editor/typst-ts-web-compiler";
p.version = "0.7.0-rc2-jump.1";
p.private = true;
delete p.scripts;
delete p.devDependencies;
fs.writeFileSync(out + "/package.json", JSON.stringify(p, null, 2) + "\n");
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const wasm = fs.readFileSync(out + "/pkg/typst_ts_web_compiler_bg.wasm");
const info = {
  upstreamCommit: commit,
  patchSha256: sha(fs.readFileSync(patch)),
  wasmSha256: sha(wasm),
  wasmBytes: wasm.length,
};
fs.writeFileSync(out + "/BUILD_INFO.json", JSON.stringify(info, null, 2) + "\n");
JS

case "$TMP_OUT/" in
  "$OUT_DIR"/*)
    echo "build.sh: temp dir $TMP_OUT is inside $OUT_DIR" >&2
    exit 1
    ;;
esac
mkdir -p "$(dirname "$OUT_DIR")"
rm -rf "$OUT_DIR"
mv "$TMP_OUT" "$OUT_DIR"

echo "build wall time: $(( $(date +%s) - START ))s" >&2
echo "wasm: $OUT_DIR/pkg/typst_ts_web_compiler_bg.wasm ($(wc -c < "$OUT_DIR/pkg/typst_ts_web_compiler_bg.wasm" | tr -d ' ') bytes)"
