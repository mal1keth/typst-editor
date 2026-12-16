# Release identity helpers, sourced by build.sh, fetch.sh and pack.sh. Functions only.

# sha256_file <file>: print the sha256 of a file (read via stdin, so no file name is in the output).
sha256_file() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 < "$1" | cut -d' ' -f1; else sha256sum < "$1" | cut -d' ' -f1; fi
}

# inputs_manifest <compiler-dir>: one "<relative path> <sha256>" line per build input, in fixed order.
inputs_manifest() {
  local dir="$1" f
  for f in UPSTREAM TOOLCHAIN jump.patch build.sh lib/paths.sh lib/inputs.sh; do
    printf '%s %s\n' "$f" "$(sha256_file "$dir/$f")"
  done
}

# inputs_sha256 <compiler-dir>: print the sha256 of the manifest text.
inputs_sha256() {
  local tmp h
  tmp="$(mktemp "${TMPDIR:-/tmp}/inputs-manifest.XXXXXX")"
  inputs_manifest "$1" > "$tmp" || { rm -f "$tmp"; return 1; }
  h="$(sha256_file "$tmp")"
  rm -f "$tmp"
  printf '%s\n' "$h"
}

# check_wasm_bindgen <expected-version> <Cargo.lock>: the lock's wasm-bindgen version must equal the
# expected (TOOLCHAIN) one; with TYPST_COMPILER_REQUIRE_WASM_BINDGEN=1 so must `wasm-bindgen --version`.
check_wasm_bindgen() {
  local want="$1" lock="$2" have onpath
  have="$(awk '/^name = "wasm-bindgen"$/{f=1;next} f&&/^version = /{gsub(/"/,"",$3);print $3;exit}' "$lock" 2>/dev/null || true)"
  if [ "$have" != "$want" ]; then
    echo "${SCRIPT_NAME:-build.sh}: Cargo.lock pins wasm-bindgen '${have:-?}', TOOLCHAIN pins '$want'" >&2
    return 1
  fi
  if [ "${TYPST_COMPILER_REQUIRE_WASM_BINDGEN:-}" = "1" ]; then
    onpath="$(wasm-bindgen --version 2>/dev/null | awk '{print $2}' || true)"
    if [ "$onpath" != "$want" ]; then
      echo "${SCRIPT_NAME:-build.sh}: wasm-bindgen on PATH is '${onpath:-missing}', TOOLCHAIN pins '$want'" >&2
      return 1
    fi
  fi
  return 0
}
