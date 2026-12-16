# Path guard helpers, sourced by build.sh (and fetch.sh). Functions only; no side effects.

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

# refuse_dangerous <name> <abs-path>: return 1 (with a message) if the path is / or $HOME.
refuse_dangerous() {
  local name="$1" p="$2" home
  home="$(abs_path "$HOME")"
  if [ "$p" = "/" ] || [ "$p" = "$home" ]; then
    echo "${SCRIPT_NAME:-build.sh}: refusing $name=$p" >&2
    return 1
  fi
  return 0
}
