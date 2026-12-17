#!/bin/bash
# Run heavy commands (cargo, builds, full test suites) across every worktree on this Mac,
# at most 2 at a time (D-002; widened from 1 to 2 slots on 2026-12-17: 8 cores, 16 GB).
# Slot 1 is /tmp/typst-editor-heavy.lock, the same lock older copies of this script use, so
# they keep working and count as one slot. Slot 2 is /tmp/typst-editor-heavy.lock.2.
# HEAVY_EXCLUSIVE=1 takes both slots (in a fixed order, so two exclusive jobs never deadlock):
# use it for timing-sensitive runs (benchmarks, latency, RSS, calibration).
# In shared mode, cargo is capped at 4 jobs unless CARGO_BUILD_JOBS is already set.
# Usage: bash .swarm/heavy.sh <command> [args...]
SLOTS=(/tmp/typst-editor-heavy.lock /tmp/typst-editor-heavy.lock.2)
held=()
release() { for l in "${held[@]}"; do rm -rf "$l"; done; }
trap release EXIT INT TERM HUP

try_take() {
  local l=$1 holder
  if mkdir "$l" 2>/dev/null; then echo $$ > "$l/pid"; held+=("$l"); return 0; fi
  holder=$(cat "$l/pid" 2>/dev/null)
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
    echo "heavy.sh: removing stale lock $l of dead pid $holder" >&2
    rm -rf "$l"
    if mkdir "$l" 2>/dev/null; then echo $$ > "$l/pid"; held+=("$l"); return 0; fi
  fi
  return 1
}

waited=0
if [ "${HEAVY_EXCLUSIVE:-0}" = 1 ]; then
  for l in "${SLOTS[@]}"; do
    until try_take "$l"; do
      if [ $((waited % 60)) -eq 0 ]; then echo "heavy.sh: exclusive: waiting for $l (${waited}s)" >&2; fi
      sleep 5; waited=$((waited + 5))
    done
  done
else
  export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
  while :; do
    for l in "${SLOTS[@]}"; do
      if try_take "$l"; then break 2; fi
    done
    if [ $((waited % 60)) -eq 0 ]; then echo "heavy.sh: waiting for a free slot (${waited}s)" >&2; fi
    sleep 5; waited=$((waited + 5))
  done
fi
"$@"
