# Shared pin parsing for env-check.sh and bootstrap.sh.
# Functions only. Sourcing this file must not run a command or change the machine.
# Bash 3.2 and newer (macOS /bin/bash).

# Compare dotted numeric versions. Missing parts are 0.
# Returns 0 when $1 >= $2, 1 otherwise.
version_ge() {
  local a=$1 b=$2
  local IFS=.
  local -a aa bb
  local i n x y
  aa=($a)
  bb=($b)
  n=${#aa[@]}
  if [ "${#bb[@]}" -gt "$n" ]; then
    n=${#bb[@]}
  fi
  i=0
  while [ "$i" -lt "$n" ]; do
    x=${aa[$i]:-0}
    y=${bb[$i]:-0}
    x=${x%%[^0-9]*}
    y=${y%%[^0-9]*}
    if [ -z "$x" ]; then x=0; fi
    if [ -z "$y" ]; then y=0; fi
    if [ "$x" -gt "$y" ]; then
      return 0
    fi
    if [ "$x" -lt "$y" ]; then
      return 1
    fi
    i=$((i + 1))
  done
  return 0
}

# Expand a .nvmrc pin (24, 24.11, or 24.11.0) to three components for a floor check.
pin_as_version() {
  local p=$1
  case $p in
    *.*.*) printf '%s' "$p" ;;
    *.*) printf '%s.0' "$p" ;;
    *) printf '%s.0.0' "$p" ;;
  esac
}

# 0 when actual (x.y.z, no leading v) satisfies a single-bound engines range.
# 1 when it does not. 2 when the range is not a single bound this kit parses.
engines_satisfied() {
  local actual=$1 range=$2 min
  case $range in
    \>\=*)
      min=${range#>=}
      if version_ge "$actual" "$min"; then
        return 0
      fi
      return 1
      ;;
    \>*)
      min=${range#>}
      if version_ge "$actual" "$min" && [ "$actual" != "$min" ]; then
        return 0
      fi
      return 1
      ;;
    *)
      if [ "$actual" = "$range" ]; then
        return 0
      fi
      return 2
      ;;
  esac
}

# 0 when the installed version matches a .nvmrc pin by prefix.
# Pin 24 matches 24, 24.1, and 24.1.2. Pin 24.11.0 matches only 24.11.0.
nvmrc_matches() {
  local actual=$1 pin=$2
  case $actual in
    "$pin" | "$pin".*) return 0 ;;
    *) return 1 ;;
  esac
}

# Load PINS_* from a repo root. Returns non-zero when a pin cannot be read.
pins_load() {
  local root=$1 engines_block
  PINS_ROOT=$root
  if [ ! -f "$root/.nvmrc" ] || [ ! -f "$root/package.json" ]; then
    return 1
  fi
  PINS_NVMRC=$(tr -d '[:space:]' <"$root/.nvmrc")
  PINS_PACKAGE_MANAGER=$(
    sed -n 's/^[[:space:]]*"packageManager"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
      "$root/package.json" | head -n 1
  )
  engines_block=$(
    awk '
      /"engines"[[:space:]]*:/ { e = 1 }
      e && /"node"[[:space:]]*:/ {
        line = $0
        sub(/.*"node"[[:space:]]*:[[:space:]]*"/, "", line)
        sub(/".*/, "", line)
        print line
        exit
      }
      e && /\}/ { exit }
    ' "$root/package.json"
  )
  PINS_ENGINES=$engines_block
  case $PINS_PACKAGE_MANAGER in
    pnpm@*) PINS_PNPM_VERSION=${PINS_PACKAGE_MANAGER#pnpm@} ;;
    *)
      PINS_PNPM_VERSION=
      return 1
      ;;
  esac
  case $PINS_NVMRC in
    [0-9] | [0-9].* | [0-9][0-9] | [0-9][0-9].* | [0-9][0-9][0-9] | [0-9][0-9][0-9].*) ;;
    *) return 1 ;;
  esac
  if [ -z "$PINS_ENGINES" ] || [ -z "$PINS_PNPM_VERSION" ]; then
    return 1
  fi
  return 0
}

# Last non-empty line, trimmed, so a corepack banner does not hide the version.
last_line() {
  printf '%s\n' "$1" | awk 'NF { line = $0 } END { gsub(/^[ \t]+|[ \t]+$/, "", line); print line }'
}

# stdout: status<TAB>actual<TAB>detail
# status is ok, missing, or mismatch.
# A non-zero `node -v` is missing (the binary is unusable).
pins_classify_node() {
  local out rc ver floor_rc detail
  if ! command -v node >/dev/null 2>&1; then
    printf 'missing\t\tcommand not found\n'
    return 0
  fi
  set +e
  out=$(node -v 2>&1)
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    printf 'missing\t%s\tnode -v exited %s\n' "$(last_line "$out")" "$rc"
    return 0
  fi
  ver=$(last_line "$out")
  ver=${ver#v}
  ver=${ver#V}
  if ! nvmrc_matches "$ver" "$PINS_NVMRC"; then
    printf 'mismatch\t%s\tnode %s does not match .nvmrc %s\n' "$ver" "$ver" "$PINS_NVMRC"
    return 0
  fi
  set +e
  engines_satisfied "$ver" "$PINS_ENGINES"
  floor_rc=$?
  set -e
  if [ "$floor_rc" -eq 2 ]; then
    printf 'mismatch\t%s\tengines.node %s is not a single bound this check parses\n' \
      "$ver" "$PINS_ENGINES"
    return 0
  fi
  if [ "$floor_rc" -ne 0 ]; then
    printf 'mismatch\t%s\tnode %s does not satisfy engines.node %s\n' \
      "$ver" "$ver" "$PINS_ENGINES"
    return 0
  fi
  detail="node ${ver} matches .nvmrc ${PINS_NVMRC} and engines.node ${PINS_ENGINES}"
  printf 'ok\t%s\t%s\n' "$ver" "$detail"
}

# stdout: status<TAB>actual<TAB>detail
# A non-zero `pnpm -v`, including a corepack cache miss, is missing (unusable).
pins_classify_pnpm() {
  local out rc ver
  if [ -z "${PINS_PNPM_VERSION:-}" ]; then
    printf 'mismatch\t\tpackageManager is not pnpm@<version>\n'
    return 0
  fi
  if ! command -v pnpm >/dev/null 2>&1; then
    printf 'missing\t\tcommand not found\n'
    return 0
  fi
  set +e
  out=$(pnpm -v 2>&1)
  rc=$?
  set -e
  ver=$(last_line "$out")
  if [ "$rc" -ne 0 ]; then
    # One line, capped, so the JSON detail stays a single field.
    out=$(printf '%s' "$out" | tr '\n' ' ' | cut -c1-300)
    printf 'missing\t%s\tpnpm unusable: %s\n' "$ver" "$out"
    return 0
  fi
  case $ver in
    "$PINS_PNPM_VERSION")
      printf 'ok\t%s\tpnpm %s matches packageManager %s\n' \
        "$ver" "$ver" "$PINS_PACKAGE_MANAGER"
      ;;
    *)
      printf 'mismatch\t%s\tpnpm %s does not match packageManager %s\n' \
        "$ver" "$ver" "$PINS_PACKAGE_MANAGER"
      ;;
  esac
}
