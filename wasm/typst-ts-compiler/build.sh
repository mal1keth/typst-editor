#!/usr/bin/env bash
# Build typst.ts v0.7.0-rc2 + jump.patch into wasm/dist/typst-ts-web-compiler.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
. "$HERE/UPSTREAM" 2>/dev/null || true
TYPST_TS_DIR="${TYPST_TS_DIR:-$HOME/.cache/typst-editor/typst.ts-af2047e}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$TYPST_TS_DIR/target}"
OUT_DIR="${OUT_DIR:-$ROOT/wasm/dist/typst-ts-web-compiler}"
PATCH="$HERE/jump.patch"
START=$(date +%s)

if [ ! -d "$TYPST_TS_DIR" ]; then
  mkdir -p "$(dirname "$TYPST_TS_DIR")"
  git clone --depth 1 --branch "$tag" "$repo" "$TYPST_TS_DIR"
fi
head="$(git -C "$TYPST_TS_DIR" rev-parse HEAD)"
if [ "$head" != "$commit" ]; then
  echo "build.sh: $TYPST_TS_DIR is at $head, expected $commit" >&2
  exit 1
fi

git -C "$TYPST_TS_DIR" checkout -- .
git -C "$TYPST_TS_DIR" clean -fd -- packages/compiler
git -C "$TYPST_TS_DIR" apply "$PATCH"

cd "$TYPST_TS_DIR/packages/compiler"
wasm-pack build --release --target web --scope myriaddreamin -- --no-default-features --features web,misc
node ../tools/wasm-debundle.mjs

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR/pkg"
for f in wasm-pack-shim.mjs wasm-pack-shim.d.mts typst_ts_web_compiler.mjs typst_ts_web_compiler.d.ts \
  typst_ts_web_compiler_bg.wasm typst_ts_web_compiler_bg.wasm.d.ts; do
  cp "pkg/$f" "$OUT_DIR/pkg/$f"
done

node - "$TYPST_TS_DIR/packages/compiler/package.json" "$OUT_DIR" "$PATCH" "$commit" <<'JS'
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

echo "wasm: $OUT_DIR/pkg/typst_ts_web_compiler_bg.wasm ($(wc -c < "$OUT_DIR/pkg/typst_ts_web_compiler_bg.wasm" | tr -d ' ') bytes)"
echo "build wall time: $(( $(date +%s) - START ))s" >&2
