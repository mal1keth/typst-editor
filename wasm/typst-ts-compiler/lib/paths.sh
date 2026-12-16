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

# kv_get <file> <key>: print the value of the first "key=" line, verbatim to end of line (no quote or
# comment processing, never sourced). Prints nothing if the file or key is missing.
kv_get() {
  local line
  [ -r "$1" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "$2="*)
        printf '%s\n' "${line#"$2="}"
        return 0
        ;;
    esac
  done < "$1"
  return 0
}

# replaceable_dir <name> <abs-path>: return 0 if the path is missing, an empty directory, or a previous
# build output (a directory with a top-level BUILD_INFO.json file, a pkg/ directory and a package.json
# named @typst-editor/typst-ts-web-compiler).
replaceable_dir() {
  local name="$1" p="$2" pkgname
  if [ ! -e "$p" ] && [ ! -L "$p" ]; then return 0; fi
  if [ -d "$p" ] && [ ! -L "$p" ]; then
    if [ -z "$(ls -A "$p" 2>/dev/null)" ]; then return 0; fi
    if [ -f "$p/BUILD_INFO.json" ] && [ -d "$p/pkg" ] && [ -f "$p/package.json" ]; then
      pkgname="$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).name))}catch(e){}' "$p/package.json" 2>/dev/null || true)"
      if [ "$pkgname" = "@typst-editor/typst-ts-web-compiler" ]; then return 0; fi
    fi
  fi
  echo "${SCRIPT_NAME:-build.sh}: refusing to replace $name=$p (not empty and not a previous build output)" >&2
  return 1
}

# acquire_lock <lock-dir>: mkdir lock holding our pid and an "owner" marker. Only a marked lock is ever
# removed, and only when its pid is not running or (no pid) it is older than 10 minutes. A directory
# without the marker is never touched (return 1). Caller removes the lock on exit (only if its pid is ours).
acquire_lock() {
  local lock="$1" waited=0 holder mkerr tries
  mkdir -p "$(dirname "$lock")"
  while ! mkerr=$(mkdir "$lock" 2>&1); do
    if [ ! -d "$lock" ]; then
      echo "${SCRIPT_NAME:-build.sh}: cannot create lock $lock: $mkerr" >&2
      return 1
    fi
    # The owner marker is written right after mkdir; give a racing creator a moment.
    tries=0
    while [ "$(cat "$lock/owner" 2>/dev/null || true)" != "typst-compiler" ] && [ "$tries" -lt 3 ]; do
      sleep 1
      tries=$((tries + 1))
    done
    if [ "$(cat "$lock/owner" 2>/dev/null || true)" != "typst-compiler" ]; then
      echo "${SCRIPT_NAME:-build.sh}: $lock exists and is not a typst-compiler lock; not touching it" >&2
      return 1
    fi
    holder=$(cat "$lock/pid" 2>/dev/null || true)
    if [ -n "$holder" ] && ! ps -p "$holder" >/dev/null 2>&1; then
      echo "${SCRIPT_NAME:-build.sh}: removing stale lock of dead pid $holder" >&2
      if ! rm -rf "$lock" || [ -e "$lock" ]; then
        echo "${SCRIPT_NAME:-build.sh}: cannot remove stale lock $lock" >&2
        return 1
      fi
      continue
    fi
    if [ -z "$holder" ] && [ -n "$(find "$lock" -maxdepth 0 -mmin +10 2>/dev/null)" ]; then
      echo "${SCRIPT_NAME:-build.sh}: removing stale pid-less lock older than 10 minutes" >&2
      if ! rm -rf "$lock" || [ -e "$lock" ]; then
        echo "${SCRIPT_NAME:-build.sh}: cannot remove stale lock $lock" >&2
        return 1
      fi
      continue
    fi
    if [ $((waited % 60)) -eq 0 ]; then
      echo "${SCRIPT_NAME:-build.sh}: waiting for lock $lock held by pid ${holder:-?} (${waited}s)" >&2
    fi
    sleep 5
    waited=$((waited + 5))
  done
  echo typst-compiler > "$lock/owner"
  echo $$ > "$lock/pid"
}
