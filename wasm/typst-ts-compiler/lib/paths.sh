# Path guard helpers, sourced by build.sh, fetch.sh and pack.sh. Functions only; no side effects.

# abs_path <path>: print the absolute, lexically normalised form of <path>.
abs_path() {
  local p="$1" seg out="" IFS=/
  case "$p" in
    /*) ;;
    *) p="$PWD/$p" ;;
  esac
  local -a parts stack=()
  read -r -a parts <<<"$p" || true
  for seg in "${parts[@]+"${parts[@]}"}"; do
    case "$seg" in
      "" | .) ;;
      ..) [ "${#stack[@]}" -gt 0 ] && unset 'stack[${#stack[@]}-1]' ;;
      *) stack+=("$seg") ;;
    esac
  done
  for seg in "${stack[@]+"${stack[@]}"}"; do out="$out/$seg"; done
  printf '%s\n' "${out:-/}"
}

# refuse_protected <name> <abs-path> <protected-abs-path>...: return 1 (with a message) if the path
# is / or equals, or is an ancestor of, any protected path.
refuse_protected() {
  local name="$1" p="$2" q
  shift 2
  if [ "$p" = "/" ]; then
    echo "${SCRIPT_NAME:-build.sh}: refusing $name=$p (it is or contains /)" >&2
    return 1
  fi
  for q in "$@"; do
    [ -n "$q" ] || continue
    q="$(abs_path "$q")"
    case "$q/" in
      "$p"/*)
        echo "${SCRIPT_NAME:-build.sh}: refusing $name=$p (it is or contains $q)" >&2
        return 1
        ;;
    esac
  done
  return 0
}

# replaceable_dir <name> <abs-path>: return 0 if the path is missing, an empty directory, or a previous
# build output (a directory with a top-level BUILD_INFO.json file and a pkg/ directory).
replaceable_dir() {
  local name="$1" p="$2"
  if [ ! -e "$p" ] && [ ! -L "$p" ]; then return 0; fi
  if [ -d "$p" ]; then
    if [ -z "$(ls -A "$p" 2>/dev/null)" ]; then return 0; fi
    if [ -f "$p/BUILD_INFO.json" ] && [ -d "$p/pkg" ]; then return 0; fi
  fi
  echo "${SCRIPT_NAME:-build.sh}: refusing to replace $name=$p (not empty and not a previous build output)" >&2
  return 1
}

# acquire_lock <lock-dir>: mkdir lock holding our pid; removes stale locks. Caller must remove it
# (only if "$LOCK/pid" is still ours) on exit.
acquire_lock() {
  local lock="$1" waited=0 holder mkerr
  mkdir -p "$(dirname "$lock")"
  while ! mkerr=$(mkdir "$lock" 2>&1); do
    if [ ! -d "$lock" ]; then
      echo "${SCRIPT_NAME:-build.sh}: cannot create lock $lock: $mkerr" >&2
      return 1
    fi
    holder=$(cat "$lock/pid" 2>/dev/null || true)
    if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
      echo "${SCRIPT_NAME:-build.sh}: removing stale lock of dead pid $holder" >&2
      rm -rf "$lock"
      continue
    fi
    if [ -z "$holder" ] && [ -n "$(find "$lock" -maxdepth 0 -mmin +10 2>/dev/null)" ]; then
      echo "${SCRIPT_NAME:-build.sh}: removing stale pid-less lock older than 10 minutes" >&2
      rm -rf "$lock"
      continue
    fi
    if [ $((waited % 60)) -eq 0 ]; then
      echo "${SCRIPT_NAME:-build.sh}: waiting for lock $lock held by pid ${holder:-?} (${waited}s)" >&2
    fi
    sleep 5
    waited=$((waited + 5))
  done
  echo $$ > "$lock/pid"
}
