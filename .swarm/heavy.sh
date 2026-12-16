#!/bin/bash
# Run one heavy command (web build, pnpm bench) at a time across all swarm worktrees.
# This Mac swaps under load: never two builds or bench runs at once (D-007).
# Usage: bash .swarm/heavy.sh <command> [args...]
LOCK=/tmp/typst-editor-heavy.lock
waited=0
while ! mkdir "$LOCK" 2>/dev/null; do
  holder=$(cat "$LOCK/pid" 2>/dev/null)
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
    echo "heavy.sh: removing stale lock of dead pid $holder" >&2
    rm -rf "$LOCK"
    continue
  fi
  if [ $((waited % 60)) -eq 0 ]; then echo "heavy.sh: waiting for lock held by pid ${holder:-?} (${waited}s)" >&2; fi
  sleep 5; waited=$((waited + 5))
done
echo $$ > "$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT INT TERM HUP
"$@"
