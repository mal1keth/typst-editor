#!/bin/bash
# Every cargo command in this swarm goes through here (D-002):
#   bash .swarm/cargo.sh build | test | check | clippy ... [args]
#   bash .swarm/cargo.sh both [args]   = build + test under one lock hold
# - one machine-wide lock (shared with heavy.sh), so builds never overlap;
# - one shared target dir for all worktrees, so dependencies compile once;
# - after `build`, the binary is copied into this worktree, where the parity
#   harness looks for it: rust-server/target/debug/typst-editor-server.
set -u
root=$(git rev-parse --show-toplevel) || exit 1
export CARGO_TARGET_DIR="$HOME/.cache/typst-editor/rust-target"
export CARGO_BUILD_JOBS=4
mkdir -p "$CARGO_TARGET_DIR"
sub=${1:-}
inner() {
  if [ "$sub" = both ]; then
    # build + test under ONE lock hold (saves a second wait in the queue)
    shift
    cargo build "$@" --manifest-path "$root/rust-server/Cargo.toml" || return $?
    cargo test "$@" --manifest-path "$root/rust-server/Cargo.toml" || return $?
    sub=build
    set -- build "$@"
  else
    cargo "$@" --manifest-path "$root/rust-server/Cargo.toml" || return $?
  fi
  if [ "$sub" = build ]; then
    profile=debug
    for a in "$@"; do [ "$a" = --release ] && profile=release; done
    mkdir -p "$root/rust-server/target/$profile"
    cp "$CARGO_TARGET_DIR/$profile/typst-editor-server" "$root/rust-server/target/$profile/typst-editor-server.tmp" \
      && mv -f "$root/rust-server/target/$profile/typst-editor-server.tmp" "$root/rust-server/target/$profile/typst-editor-server"
  fi
}
export -f inner 2>/dev/null
bash "$root/.swarm/heavy.sh" bash -c "sub='$sub' root='$root'; $(declare -f inner); inner \"\$@\"" inner "$@"
