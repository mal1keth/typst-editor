#!/usr/bin/env bash
# Copy templates/_shared/lib.typ into every template directory that imports it.
#
# Each template is a self-contained Typst project (no registry packages), so
# a template that uses the shared helpers carries its own copy. Edit
# _shared/lib.typ, then run this script to update the copies.
#
#   bash templates/sync-lib.sh           copy _shared/lib.typ into each importer
#   bash templates/sync-lib.sh --check   exit 1 if an importer's copy differs or
#                                        is missing, or a non-importer has a lib.typ
#
# A template directory is any directory under templates/ that holds a
# template.json and whose name does not start with "_". It imports lib if any
# *.typ file anywhere under it (recursive), not itself named lib.typ at any
# depth, contains a quoted path whose last segment is exactly lib.typ, i.e.
# matches grep -E '"(\.\./|/)*lib\.typ"' ("lib.typ", "/lib.typ", "../lib.typ"
# count; "table-lib.typ" and "mylib.typ" do not). The copy target stays
# <slug>/lib.typ.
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

  imports=0
  while IFS= read -r typ; do
    [ "$(basename "$typ")" = "lib.typ" ] && continue
    if grep -qE '"(\.\./|/)*lib\.typ"' "$typ"; then
      imports=1
      break
    fi
  done < <(find "$dir" -type f -name '*.typ')

  if [ "$imports" = 0 ]; then
    if [ "$mode" = "--check" ] && [ -e "$dir/lib.typ" ]; then
      echo "templates/$dir/lib.typ exists but no file imports it" >&2
      status=1
    fi
    continue
  fi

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
