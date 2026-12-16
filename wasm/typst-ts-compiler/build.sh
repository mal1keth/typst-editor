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

SCRIPT_NAME=build.sh
. "$HERE/lib/paths.sh"
. "$HERE/lib/inputs.sh"
TYPST_TS_DIR="$(abs_path "${TYPST_TS_DIR:-$HOME/.cache/typst-editor/typst.ts-${commit:0:7}}")"
CARGO_TARGET_DIR="$(abs_path "${CARGO_TARGET_DIR:-$TYPST_TS_DIR/target}")"
export CARGO_TARGET_DIR
OUT="$(abs_path "${TYPST_COMPILER_OUT_DIR:-$ROOT/wasm/dist/typst-ts-web-compiler}")"
HOME_ABS="$(abs_path "$HOME")"
refuse_protected TYPST_TS_DIR "$TYPST_TS_DIR" "$ROOT" "$PWD" "$HOME_ABS" || exit 1
refuse_protected CARGO_TARGET_DIR "$CARGO_TARGET_DIR" "$ROOT" "$PWD" "$HOME_ABS" || exit 1
refuse_protected TYPST_COMPILER_OUT_DIR "$OUT" "$ROOT" "$PWD" "$HOME_ABS" "$TYPST_TS_DIR" "$CARGO_TARGET_DIR" || exit 1
replaceable_dir TYPST_COMPILER_OUT_DIR "$OUT" || exit 1
START=$(date +%s)

# Exclusive lock on the checkout for the whole build.
LOCK="$TYPST_TS_DIR.build-lock"
acquire_lock "$LOCK" || exit 1
TMP_OUT=""
PATCH=""
release_lock() {
  if [ "$(cat "$LOCK/pid" 2>/dev/null || true)" = "$$" ]; then rm -rf "$LOCK"; fi
  if [ -n "$TMP_OUT" ]; then rm -rf "$TMP_OUT"; fi
  if [ -n "$PATCH" ]; then rm -rf "$PATCH"; fi
}
trap release_lock EXIT
trap 'exit 1' INT TERM HUP

PATCH="$(mktemp "${TMPDIR:-/tmp}/jump-patch.XXXXXX")"
INPUTS_MANIFEST="$(inputs_manifest "$HERE")"
INPUTS_SHA="$(inputs_sha256 "$HERE")"

# Toolchain pins (TOOLCHAIN): key=value lines, never sourced.
rust="" wasm_pack="" wasm_bindgen=""
while IFS='=' read -r k v || [ -n "$k" ]; do
  case "$k" in
    rust) rust="$v" ;;
    wasm_pack) wasm_pack="$v" ;;
    wasm_bindgen) wasm_bindgen="$v" ;;
  esac
done < "$HERE/TOOLCHAIN"
if [ -z "$rust" ] || [ -z "$wasm_pack" ] || [ -z "$wasm_bindgen" ]; then
  echo "build.sh: TOOLCHAIN missing or incomplete" >&2
  exit 1
fi
have_wp="$(wasm-pack --version | awk '{print $2}')"
if [ "$have_wp" != "$wasm_pack" ]; then
  echo "build.sh: wasm-pack is $have_wp, TOOLCHAIN pins $wasm_pack" >&2
  exit 1
fi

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
up_rust="$(sed -n 's/^channel *= *"\(.*\)".*/\1/p' "$TYPST_TS_DIR/rust-toolchain.toml" | head -n 1)"
if [ "$up_rust" != "$rust" ]; then
  echo "build.sh: upstream rust-toolchain.toml channel is '$up_rust', TOOLCHAIN pins '$rust'" >&2
  exit 1
fi

# Pristine reset (reset drops intent-to-add entries; pkg/ is skipped by git clean).
git -C "$TYPST_TS_DIR" reset -q
git -C "$TYPST_TS_DIR" checkout -- .
git -C "$TYPST_TS_DIR" clean -fd -- packages/compiler
rm -rf "$TYPST_TS_DIR/packages/compiler/pkg"
git -C "$TYPST_TS_DIR" apply "$PATCH"

cd "$TYPST_TS_DIR/packages/compiler"
wasm-pack build --release --target web --scope myriaddreamin -- --locked --no-default-features --features web,misc
node ../tools/wasm-debundle.mjs

for f in pkg/typst_ts_web_compiler.mjs pkg/wasm-pack-shim.mjs; do
  if [ ! -f "$f" ]; then
    echo "build.sh: expected $f after wasm-debundle.mjs, but it is missing" >&2
    exit 1
  fi
done

mkdir -p "$(dirname "$OUT")"
TMP_OUT="$(mktemp -d "$(dirname "$OUT")/.typst-compiler.XXXXXX")"
mkdir -p "$TMP_OUT/pkg"
for f in wasm-pack-shim.mjs wasm-pack-shim.d.mts typst_ts_web_compiler.mjs typst_ts_web_compiler.d.ts \
  typst_ts_web_compiler_bg.wasm typst_ts_web_compiler_bg.wasm.d.ts; do
  cp "pkg/$f" "$TMP_OUT/pkg/$f"
done

node - "$TYPST_TS_DIR/packages/compiler/package.json" "$TMP_OUT" "$PATCH" "$commit" "$INPUTS_SHA" "$INPUTS_MANIFEST" <<'JS'
const fs = require("fs");
const crypto = require("crypto");
const [pkgPath, out, patch, commit, inputsSha256, manifest] = process.argv.slice(2);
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
  inputsSha256,
  inputs: Object.fromEntries(manifest.split("\n").filter(Boolean).map((l) => l.split(" "))),
  patchSha256: sha(fs.readFileSync(patch)),
  wasmSha256: sha(wasm),
  wasmBytes: wasm.length,
};
fs.writeFileSync(out + "/BUILD_INFO.json", JSON.stringify(info, null, 2) + "\n");
JS

# Replace the output (not atomic: rm then mv). Re-check right before deleting.
replaceable_dir TYPST_COMPILER_OUT_DIR "$OUT" || exit 1
rm -rf "$OUT"
mv "$TMP_OUT" "$OUT"
TMP_OUT=""

echo "build wall time: $(( $(date +%s) - START ))s" >&2
echo "wasm: $OUT/pkg/typst_ts_web_compiler_bg.wasm ($(wc -c < "$OUT/pkg/typst_ts_web_compiler_bg.wasm" | tr -d ' ') bytes)"
