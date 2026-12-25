#!/usr/bin/env bash
# Compiles what the LaTeX converter writes: the expected project of every fixture, and every symbol
# it knows. Needs the Typst CLI the server uses (the version in rust-server/Dockerfile) on PATH.
set -euo pipefail

cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

failed=0
for f in symbols.typ $(grep -rl '^#show: paper' fixtures/*/expected --include='*.typ' --exclude=template.typ); do
  if typst compile --ignore-system-fonts --root . "$f" "$out/out.pdf" 2> "$out/log" && ! grep -q '^warning' "$out/log"; then
    echo "ok   $f"
  else
    echo "FAIL $f"
    cat "$out/log"
    failed=1
  fi
done
exit "$failed"
