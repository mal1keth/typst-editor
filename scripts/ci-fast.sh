#!/usr/bin/env bash
# Runs what a pull request's fast CI jobs run (.github/workflows/ci.yml), so a failure shows up before
# you push: Rust (build, test, clippy), web (compiler script checks, tests, type-check, lint, build),
# the parity suite's type-check and lint, then the templates. Stops at the first failure.
#
# Usage: bash scripts/ci-fast.sh [--rust] [--web] [--quick]
#   --rust   only the Rust job
#   --web    only the rest: web, parity type-check and lint, templates
#   --quick  skip the slow test runs (cargo test and the web tests)
# HEAVY=<lock script>  run the heavy commands as "$HEAVY <command>..." (a build lock shared with other
#                      jobs on this machine); without it they run directly.
#
# The parity suites and the Docker image run on main, not on pull requests, so they are not here.
set -euo pipefail

cd "$(dirname "$0")/.."

rust=false web=false quick=false
for arg in "$@"; do
  case "$arg" in
    --rust) rust=true ;;
    --web) web=true ;;
    --quick) quick=true ;;
    -h | --help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ci-fast.sh: unknown option $arg (see --help)" >&2; exit 2 ;;
  esac
done
if [ "$rust" = false ] && [ "$web" = false ]; then rust=true web=true; fi

heavy=()
if [ -n "${HEAVY:-}" ]; then read -r -a heavy <<<"$HEAVY"; fi

job=
# step <label> <command>...: runs one command of the current job; on failure names the job and exits.
step() {
  local label=$1; shift
  echo
  echo "==> $job: $label"
  if ! "$@"; then
    echo
    echo "$job failed ($label)" >&2
    exit 1
  fi
}
# heavy_step: the same, through $HEAVY when it is set.
heavy_step() {
  local label=$1; shift
  step "$label" ${heavy[@]+"${heavy[@]}"} "$@"
}
skip() { echo; echo "==> $job: $1 skipped"; }

if [ "$rust" = true ]; then
  job=Rust
  # CI builds with the Dockerfile's FROM rust:<version>. Use that toolchain when rustup has it, so
  # clippy matches CI's lints.
  cargo=(cargo)
  want=$(sed -n 's/^FROM rust:\([0-9][0-9.]*\)-.*/\1/p' rust-server/Dockerfile | head -n 1)
  have=
  if command -v rustup >/dev/null; then
    have=$(rustup toolchain list | awk '{print $1}' | grep -E "^${want//./\\.}(\.[0-9]+)?-" | sort -V | tail -n 1 || true)
  fi
  if [ -n "$have" ]; then
    cargo=(cargo "+$have")
  else
    echo "note: CI uses Rust $want; running the default toolchain ($(rustc --version))"
  fi
  cd rust-server
  heavy_step "cargo build" "${cargo[@]}" build --locked
  if [ "$quick" = true ]; then skip "cargo test"; else heavy_step "cargo test" "${cargo[@]}" test --locked; fi
  heavy_step "cargo clippy" "${cargo[@]}" clippy --locked --all-targets -- -D warnings
  cd ..
fi

if [ "$web" = true ]; then
  job=Web
  if [ ! -f wasm/dist/typst-ts-web-compiler/FETCHED.json ]; then
    step "fetch the pinned compiler" bash wasm/typst-ts-compiler/fetch.sh
  fi
  step "pnpm install" pnpm install --frozen-lockfile
  step "compiler release script checks" \
    node --test wasm/typst-ts-compiler/test/build-guards.test.mjs wasm/typst-ts-compiler/test/pin.test.mjs
  # The render tests need the Typst CLI 0.15 or newer on PATH (or TYPST_BIN), as in CI.
  if [ "$quick" = true ]; then skip "tests (vitest, node --test)"; else heavy_step "tests" pnpm --filter @typst-editor/web test; fi
  heavy_step "type-check" pnpm --filter @typst-editor/web type-check
  heavy_step "lint" pnpm --filter @typst-editor/web lint
  heavy_step "build" pnpm --filter @typst-editor/web build

  job=Parity
  heavy_step "type-check" pnpm --filter @typst-editor/parity type-check
  heavy_step "lint" pnpm --filter @typst-editor/parity lint

  job=Templates
  if command -v typst >/dev/null; then
    pinned=$(sed -n 's/^ARG TYPST_VERSION=//p' rust-server/Dockerfile)
    case "$(typst --version)" in
      "typst $pinned"*) ;;
      *) echo "note: CI checks the templates with Typst $pinned; this is $(typst --version)" ;;
    esac
    step "templates/check.sh" bash templates/check.sh
    step "what the LaTeX converter writes" bash rust-server/latex/tests/compile.sh
  else
    skip "templates/check.sh and the LaTeX converter's output (no typst on PATH)"
  fi
fi

echo
echo "ci-fast: all checks passed"
