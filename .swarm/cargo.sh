#!/bin/bash
# Every cargo command in this swarm goes through here (D-002, D-042):
#   bash .swarm/cargo.sh build | test | check | clippy ... [args]
#   bash .swarm/cargo.sh both [args]   = build + test under one lock hold
# - one machine-wide lock (shared with heavy.sh), so builds never overlap;
# - each worktree builds into ITS OWN target dir, rust-server/target (where the
#   parity harness finds the binary). The first time, it is seeded with an APFS
#   copy-on-write clone of the shared warm dir, so dependencies are not rebuilt,
#   and this crate's own artifacts are deleted from the clone, so a worktree can
#   never pick up another worktree's compiled code (cargo hashes path packages by
#   their path relative to the workspace, which is the same in every worktree).
set -u
root=$(git rev-parse --show-toplevel) || exit 1
shared="$HOME/.cache/typst-editor/rust-target"
target="$root/rust-server/target"
export CARGO_TARGET_DIR="$target"
export CARGO_BUILD_JOBS=4
sub=${1:-}
inner() {
  if [ ! -d "$target/debug/deps" ] && [ -d "$shared/debug/deps" ]; then
    mkdir -p "$target"
    cp -cR "$shared/debug" "$target/" 2>/dev/null || cp -R "$shared/debug" "$target/"
  fi
  # This crate's artifacts must come from THIS worktree: whenever the dir was
  # last used by another worktree (or seeded from the shared dir), drop them.
  if [ "$(cat "$target/.swarm-owner" 2>/dev/null)" != "$root" ]; then
    cargo clean -p typst-editor-server --manifest-path "$root/rust-server/Cargo.toml" >/dev/null 2>&1 || true
    rm -f "$target/debug/typst-editor-server"
    mkdir -p "$target"
    printf '%s\n' "$root" > "$target/.swarm-owner"
  fi
  if [ "$sub" = both ]; then
    shift
    cargo build "$@" --manifest-path "$root/rust-server/Cargo.toml" || return $?
    cargo test "$@" --manifest-path "$root/rust-server/Cargo.toml" || return $?
  else
    # --manifest-path must come before a `--` separator (e.g. clippy -- -D warnings).
    local pre=() post=() seen=0
    for a in "$@"; do
      if [ $seen = 0 ] && [ "$a" = "--" ]; then seen=1; continue; fi
      if [ $seen = 0 ]; then pre+=("$a"); else post+=("$a"); fi
    done
    if [ $seen = 1 ]; then
      cargo "${pre[@]}" --manifest-path "$root/rust-server/Cargo.toml" -- "${post[@]}" || return $?
    else
      cargo "${pre[@]}" --manifest-path "$root/rust-server/Cargo.toml" || return $?
    fi
  fi
}
bash "$root/.swarm/heavy.sh" bash -c "sub='$sub' root='$root' target='$target' shared='$shared'; export CARGO_TARGET_DIR CARGO_BUILD_JOBS; $(declare -f inner); inner \"\$@\"" inner "$@"
