# Release identity helpers, sourced by build.sh, fetch.sh and pack.sh. Functions only.

# sha256_file <file>: print the sha256 of a file.
sha256_file() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1; else sha256sum "$1" | cut -d' ' -f1; fi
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
