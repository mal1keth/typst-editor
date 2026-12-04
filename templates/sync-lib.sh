#!/usr/bin/env bash
# Copy templates/_shared/lib.typ into every template directory.
#
# Each template is a self-contained Typst project (no registry packages), so
# it carries its own copy of the shared helpers. Edit _shared/lib.typ, then
# run this script to update the copies.
#
#   bash templates/sync-lib.sh           copy _shared/lib.typ into every template
#   bash templates/sync-lib.sh --check   exit 1 if any copy differs or is missing
#
# A template directory is any directory under templates/ that holds a
# template.json and whose name does not start with "_".
set -euo pipefail

cd "$(dirname "$0")"
shared="_shared/lib.typ"
mode="${1:-sync}"

case "$mode" in
  sync | --check) ;;
  *)
    echo "usage: $0 [--check]" >&2
    exit 2
    ;;
esac

status=0
for json in */template.json; do
  [ -e "$json" ] || continue
  dir="${json%/template.json}"
  case "$dir" in _*) continue ;; esac

  if [ "$mode" = "--check" ]; then
    if ! cmp -s "$shared" "$dir/lib.typ"; then
      echo "lib.typ out of date: templates/$dir/lib.typ (run bash templates/sync-lib.sh)" >&2
      status=1
    fi
  else
    cp "$shared" "$dir/lib.typ"
    echo "synced templates/$dir/lib.typ"
  fi
done

exit "$status"
