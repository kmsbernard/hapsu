#!/usr/bin/env bash
# Read-only environment check for the Mac recording agent.
# Prints one JSON report. Changes nothing: pnpm probes run with
# COREPACK_ENABLE_NETWORK=0 so a corepack cache miss is reported, not downloaded.
# Exit 0 when every required item is ok. Exit 1 when a required item is missing
# or mismatch. Exit 2 on usage or pin-parse errors, and when --self-test fails.
# Bash 3.2 and newer.

set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../../../.." && pwd)
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

export COREPACK_ENABLE_NETWORK=0
export GIT_TERMINAL_PROMPT=0
export GH_PROMPT_DISABLED=1

usage() {
  cat <<'EOF' >&2
usage: env-check.sh [--self-test]

Read-only. Prints a JSON report of the Mac recording environment.
--self-test  run against this host and against stub binaries; exit 0 when
             the stubs are classified as expected (Linux: xcodebuild missing
             on the host and ok against the stub).
EOF
}

if ! pins_load "$REPO_ROOT"; then
  echo "env-check: could not read .nvmrc and packageManager from $REPO_ROOT" >&2
  exit 2
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
STATUS_FILE=$TMP/status.tsv
: >"$STATUS_FILE"
ITEMS=()
LAST_OUT=
LAST_RC=0

json_escape() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\n'/\\n}
  s=${s//$'\r'/}
  s=${s//$'\t'/ }
  printf '%s' "$s"
}

# Drop credentials before they can reach the JSON report. Remote URLs on a
# developer machine sometimes carry an access token.
redact_text() {
  sed -E \
    -e 's#(://)[^/[:space:]]+:[^/[:space:]]+@#\1redacted@#g' \
    -e 's#x-access-token:[^@[:space:]]+#x-access-token:REDACTED#g' \
    -e 's#gh[pousr]_[^[:space:]]+#REDACTED#g' \
    -e 's#github_pat_[^[:space:]]+#REDACTED#g'
}

clip() {
  printf '%s' "$1" | redact_text | tr '\n\t' '  ' | cut -c1-400
}

reset_items() {
  ITEMS=()
  : >"$STATUS_FILE"
}

add_item() {
  local id=$1 area=$2 required=$3 status=$4 command=$5 expected=$6 actual=$7 detail=$8
  local req_json=false req_flag=0 fragment
  if [ "$required" = "1" ]; then
    req_json=true
    req_flag=1
  fi
  command=$(clip "$command")
  expected=$(clip "$expected")
  actual=$(clip "$actual")
  detail=$(clip "$detail")
  fragment=$(
    printf '    {\n      "id": "%s",\n      "area": "%s",\n      "required": %s,\n      "status": "%s",\n      "command": "%s",\n      "expected": "%s",\n      "actual": "%s",\n      "detail": "%s"\n    }' \
      "$(json_escape "$id")" \
      "$(json_escape "$area")" \
      "$req_json" \
      "$(json_escape "$status")" \
      "$(json_escape "$command")" \
      "$(json_escape "$expected")" \
      "$(json_escape "$actual")" \
      "$(json_escape "$detail")"
  )
  ITEMS[${#ITEMS[@]}]=$fragment
  printf '%s\t%s\t%s\t%s\n' "$id" "$req_flag" "$status" "$actual" >>"$STATUS_FILE"
}

# Run a command with a watchdog. 124 on timeout. Does not use coreutils timeout,
# which macOS does not ship.
run_timeout() {
  local secs=$1
  shift
  local pid i rc
  "$@" &
  pid=$!
  i=0
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$i" -ge "$secs" ]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 124
    fi
    sleep 1
    i=$((i + 1))
  done
  set +e
  wait "$pid"
  rc=$?
  set -e
  return "$rc"
}

capture() {
  local secs=$1
  shift
  set +e
  LAST_OUT=$(run_timeout "$secs" "$@" 2>&1)
  LAST_RC=$?
  set -e
  LAST_OUT=$(clip "$LAST_OUT")
}

check_bin() {
  local id=$1 area=$2 required=$3 bin=$4
  shift 4
  local cmd=$bin a
  for a in "$@"; do
    cmd="$cmd $a"
  done
  if ! command -v "$bin" >/dev/null 2>&1; then
    add_item "$id" "$area" "$required" "missing" "$cmd" "" "" "command not found"
    return 0
  fi
  capture 20 "$bin" "$@"
  if [ "$LAST_RC" -eq 0 ]; then
    add_item "$id" "$area" "$required" "ok" "$cmd" "" "$LAST_OUT" "exit 0"
  elif [ "$LAST_RC" -eq 124 ]; then
    add_item "$id" "$area" "$required" "missing" "$cmd" "" "$LAST_OUT" "timed out"
  else
    add_item "$id" "$area" "$required" "missing" "$cmd" "" "$LAST_OUT" "exit $LAST_RC"
  fi
}

check_node() {
  local line status actual detail
  line=$(pins_classify_node)
  IFS=$'\t' read -r status actual detail <<EOF
$line
EOF
  add_item "node" "node" "1" "$status" "node -v" \
    ".nvmrc ${PINS_NVMRC}; engines.node ${PINS_ENGINES}" \
    "$actual" "$detail"
}

check_pnpm() {
  local line status actual detail
  line=$(pins_classify_pnpm)
  IFS=$'\t' read -r status actual detail <<EOF
$line
EOF
  add_item "pnpm" "node" "1" "$status" "pnpm -v" \
    "$PINS_PACKAGE_MANAGER" "$actual" "$detail"
}

check_android_sdk() {
  local home=${ANDROID_HOME:-} root=${ANDROID_SDK_ROOT:-} shown
  shown="ANDROID_HOME=${home} ANDROID_SDK_ROOT=${root}"
  if [ -n "$home" ] && [ -d "$home" ]; then
    add_item "android_sdk" "android" "1" "ok" "echo ANDROID_HOME ANDROID_SDK_ROOT" \
      "a directory" "$shown" "ANDROID_HOME is a directory"
  elif [ -n "$root" ] && [ -d "$root" ]; then
    add_item "android_sdk" "android" "1" "ok" "echo ANDROID_HOME ANDROID_SDK_ROOT" \
      "a directory" "$shown" "ANDROID_SDK_ROOT is a directory"
  elif [ -n "$home$root" ]; then
    add_item "android_sdk" "android" "1" "mismatch" "echo ANDROID_HOME ANDROID_SDK_ROOT" \
      "a directory" "$shown" "set but not a directory"
  else
    add_item "android_sdk" "android" "1" "missing" "echo ANDROID_HOME ANDROID_SDK_ROOT" \
      "a directory" "" "ANDROID_HOME and ANDROID_SDK_ROOT are unset"
  fi
}

check_avds() {
  if ! command -v emulator >/dev/null 2>&1; then
    add_item "emulator_avds" "android" "1" "missing" "emulator -list-avds" \
      "one or more AVDs" "" "emulator command not found"
    return 0
  fi
  capture 20 emulator -list-avds
  if [ "$LAST_RC" -ne 0 ]; then
    add_item "emulator_avds" "android" "1" "missing" "emulator -list-avds" \
      "one or more AVDs" "$LAST_OUT" "exit $LAST_RC"
  elif [ -z "$LAST_OUT" ]; then
    add_item "emulator_avds" "android" "1" "mismatch" "emulator -list-avds" \
      "one or more AVDs" "" "no AVDs listed"
  else
    add_item "emulator_avds" "android" "1" "ok" "emulator -list-avds" \
      "one or more AVDs" "$LAST_OUT" "exit 0"
  fi
}

check_console() {
  local os user
  os=$(uname -s)
  if [ "$os" != "Darwin" ]; then
    add_item "console_user" "gui" "0" "missing" "stat -f%Su /dev/console" \
      "a logged-in GUI user" "" "GUI session check runs on Darwin only"
    return 0
  fi
  capture 5 stat -f%Su /dev/console
  user=$LAST_OUT
  if [ "$LAST_RC" -ne 0 ] || [ -z "$user" ]; then
    add_item "console_user" "gui" "1" "missing" "stat -f%Su /dev/console" \
      "a logged-in GUI user" "$user" "stat failed"
  elif [ "$user" = "root" ] || [ "$user" = "loginwindow" ]; then
    add_item "console_user" "gui" "1" "mismatch" "stat -f%Su /dev/console" \
      "a logged-in GUI user" "$user" "no GUI user is logged in"
  else
    add_item "console_user" "gui" "1" "ok" "stat -f%Su /dev/console" \
      "a logged-in GUI user" "$user" "exit 0"
  fi
}

check_git_remote() {
  # `git remote` prints names only. `git remote -v` can embed a token in the URL,
  # and that string must not enter the report.
  capture 10 git -C "$PINS_ROOT" remote
  if [ "$LAST_RC" -ne 0 ]; then
    add_item "git_remote" "git" "1" "missing" "git remote" "a remote" "$LAST_OUT" "exit $LAST_RC"
  elif [ -z "$LAST_OUT" ]; then
    add_item "git_remote" "git" "1" "mismatch" "git remote" "a remote" "" "no remotes"
  else
    add_item "git_remote" "git" "1" "ok" "git remote" "a remote" "$LAST_OUT" "names only; URLs are not recorded"
  fi
}

check_gh() {
  if ! command -v gh >/dev/null 2>&1; then
    add_item "gh" "git" "0" "missing" "gh auth status" "logged in" "" "command not found"
    return 0
  fi
  capture 20 gh auth status
  if [ "$LAST_RC" -eq 0 ]; then
    add_item "gh" "git" "0" "ok" "gh auth status" "logged in" "$LAST_OUT" "exit 0"
  else
    add_item "gh" "git" "0" "mismatch" "gh auth status" "logged in" "$LAST_OUT" \
      "gh is installed but not logged in"
  fi
}

check_registry() {
  local code
  if ! command -v curl >/dev/null 2>&1; then
    add_item "npm_registry" "network" "0" "missing" "curl -sI https://registry.npmjs.org/" \
      "HTTP response" "" "command not found"
    return 0
  fi
  capture 8 curl -sI --max-time 5 -o /dev/null -w '%{http_code}' https://registry.npmjs.org/
  code=$LAST_OUT
  if [ "$LAST_RC" -eq 0 ] && [ -n "$code" ] && [ "$code" != "000" ]; then
    add_item "npm_registry" "network" "0" "ok" "curl -sI https://registry.npmjs.org/" \
      "HTTP response" "$code" "exit 0"
  else
    add_item "npm_registry" "network" "0" "mismatch" "curl -sI https://registry.npmjs.org/" \
      "HTTP response" "$code" "registry unreachable"
  fi
}

check_playwright() {
  if ! command -v pnpm >/dev/null 2>&1; then
    add_item "playwright" "node" "0" "missing" "pnpm exec playwright --version" \
      "" "" "pnpm command not found"
    return 0
  fi
  # COREPACK_ENABLE_NETWORK=0 is set for this process, so a missing Playwright
  # cannot be downloaded by the probe.
  capture 20 pnpm exec playwright --version
  if [ "$LAST_RC" -eq 0 ]; then
    add_item "playwright" "node" "0" "ok" "pnpm exec playwright --version" \
      "" "$LAST_OUT" "exit 0"
  else
    add_item "playwright" "node" "0" "missing" "pnpm exec playwright --version" \
      "" "$LAST_OUT" "playwright is not available"
  fi
}

run_all_checks() {
  hash -r
  check_bin sw_vers machine 0 sw_vers
  check_bin uname_machine machine 0 uname -m
  check_bin cpu_brand machine 0 sysctl -n machdep.cpu.brand_string
  check_bin memsize machine 0 sysctl -n hw.memsize
  check_bin disk_root machine 0 df -h /
  check_bin pmset machine 0 pmset -g
  check_console
  check_bin xcodebuild xcode 1 xcodebuild -version
  check_bin xcode_select xcode 1 xcode-select -p
  check_bin simctl xcode 1 xcrun --find simctl
  check_bin simctl_runtimes xcode 0 xcrun simctl list runtimes
  check_bin simctl_devices xcode 0 xcrun simctl list devices available
  check_bin xcode_sdks xcode 0 xcodebuild -showsdks
  check_bin pod ios 1 pod --version
  check_bin ruby ios 0 ruby -v
  check_bin brew ios 0 brew --version
  check_bin java android 1 java -version
  check_android_sdk
  check_bin adb android 1 adb version
  check_bin emulator android 1 emulator -version
  check_avds
  check_bin sdkmanager android 0 sdkmanager --list_installed
  check_bin avdmanager android 0 avdmanager list avd
  check_node
  check_pnpm
  check_bin npm node 0 npm -v
  check_bin corepack node 0 corepack --version
  check_bin uv node 0 uv --version
  check_bin python3 node 0 python3 --version
  check_bin git git 1 git --version
  check_playwright
  check_bin maestro ui 0 maestro --version
  check_bin cloudflared tunnel 0 cloudflared --version
  check_bin claude agent 0 claude --version
  check_git_remote
  check_gh
  check_registry
}

write_report() {
  local dest=$1 mode=$2
  local required_ok=true id req status actual i count
  while IFS=$'\t' read -r id req status actual; do
    if [ "$req" = "1" ] && [ "$status" != "ok" ]; then
      required_ok=false
    fi
  done <"$STATUS_FILE"
  {
    printf '{\n'
    printf '  "schema": "hapsu.mac-env-check.v1",\n'
    printf '  "read_only": true,\n'
    printf '  "mode": "%s",\n' "$mode"
    printf '  "time_utc": "%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf '  "os": "%s",\n' "$(uname -s)"
    printf '  "arch": "%s",\n' "$(uname -m)"
    printf '  "repo_root": "%s",\n' "$(json_escape "$PINS_ROOT")"
    printf '  "pins": {\n'
    printf '    "nvmrc": "%s",\n' "$(json_escape "$PINS_NVMRC")"
    printf '    "engines_node": "%s",\n' "$(json_escape "$PINS_ENGINES")"
    printf '    "package_manager": "%s"\n' "$(json_escape "$PINS_PACKAGE_MANAGER")"
    printf '  },\n'
    if [ "$required_ok" = true ]; then
      printf '  "required_ok": true,\n'
    else
      printf '  "required_ok": false,\n'
    fi
    printf '  "items": [\n'
    count=${#ITEMS[@]}
    i=0
    while [ "$i" -lt "$count" ]; do
      printf '%s' "${ITEMS[$i]}"
      i=$((i + 1))
      if [ "$i" -lt "$count" ]; then
        printf ',\n'
      else
        printf '\n'
      fi
    done
    printf '  ]\n'
    printf '}\n'
  } >"$dest"
  if [ "$required_ok" = true ]; then
    REPORT_REQUIRED_OK=0
  else
    REPORT_REQUIRED_OK=1
  fi
}

status_of() {
  awk -F '\t' -v id="$2" '$1 == id { print $3; found = 1; exit } END { if (!found) print "absent" }' "$1"
}

actual_of() {
  awk -F '\t' -v id="$2" '$1 == id { print $4; found = 1; exit } END { if (!found) print "" }' "$1"
}

self_test() {
  local fix stub_node stub_bare host_xc fx_xc fx_node fx_node_ver fx_pnpm fx_pnpm_ver
  local probe probe_line probe_status pass=true os
  local ASSERTS=()

  os=$(uname -s)
  reset_items
  run_all_checks
  write_report "$TMP/host.json" "check"
  cp "$STATUS_FILE" "$TMP/host.tsv"

  case $PINS_NVMRC in
    22 | 22.*) stub_node=v99.0.0 ;;
    *) stub_node=v22.23.0 ;;
  esac
  stub_bare=${stub_node#v}

  fix=$TMP/fixtures
  mkdir -p "$fix"
  cat >"$fix/xcodebuild" <<'EOF'
#!/bin/sh
echo "Xcode 27.2"
echo "Build version 27A0"
exit 0
EOF
  cat >"$fix/node" <<EOF
#!/bin/sh
echo "$stub_node"
exit 0
EOF
  cat >"$fix/pnpm" <<'EOF'
#!/bin/sh
echo "Error: Cannot find pnpm@12.18.0 in the corepack cache" >&2
exit 1
EOF
  chmod +x "$fix/xcodebuild" "$fix/node" "$fix/pnpm"

  reset_items
  PATH="$fix:$PATH" run_all_checks
  write_report "$TMP/fixture.json" "check"
  cp "$STATUS_FILE" "$TMP/fixture.tsv"

  probe=$TMP/pnpm-mismatch
  mkdir -p "$probe"
  cat >"$probe/pnpm" <<'EOF'
#!/bin/sh
echo "9.9.9"
exit 0
EOF
  chmod +x "$probe/pnpm"
  probe_line=$(PATH="$probe:$PATH" pins_classify_pnpm)
  probe_status=${probe_line%%$'\t'*}

  add_assert() {
    local name=$1 expect=$2 actual=$3 ok_json=false fragment
    if [ "$expect" = "$actual" ]; then
      ok_json=true
    else
      pass=false
    fi
    fragment=$(
      printf '    {"name": "%s", "expect": "%s", "actual": "%s", "ok": %s}' \
        "$(json_escape "$name")" \
        "$(json_escape "$expect")" \
        "$(json_escape "$actual")" \
        "$ok_json"
    )
    ASSERTS[${#ASSERTS[@]}]=$fragment
  }

  host_xc=$(status_of "$TMP/host.tsv" xcodebuild)
  if [ "$os" = "Linux" ]; then
    add_assert "host_xcodebuild" "missing" "$host_xc"
  else
    add_assert "host_xcodebuild_recorded" "$host_xc" "$host_xc"
  fi
  fx_xc=$(status_of "$TMP/fixture.tsv" xcodebuild)
  add_assert "fixture_xcodebuild" "ok" "$fx_xc"
  fx_node=$(status_of "$TMP/fixture.tsv" node)
  add_assert "fixture_node" "mismatch" "$fx_node"
  fx_node_ver=$(actual_of "$TMP/fixture.tsv" node)
  add_assert "fixture_node_version" "$stub_bare" "$fx_node_ver"
  fx_pnpm=$(status_of "$TMP/fixture.tsv" pnpm)
  add_assert "fixture_pnpm" "missing" "$fx_pnpm"
  fx_pnpm_ver=$(actual_of "$TMP/fixture.tsv" pnpm)
  case $fx_pnpm_ver in
    *12.18.0*) add_assert "fixture_pnpm_cache_text" "present" "present" ;;
    *) add_assert "fixture_pnpm_cache_text" "present" "absent" ;;
  esac
  add_assert "pnpm_version_mismatch" "mismatch" "$probe_status"
  local redacted
  redacted=$(clip 'origin https://x-access-token:ghs_EXAMPLE_TOKEN_PART@github.com/example/repo.git Token: ghs_****')
  case $redacted in
    *EXAMPLE* | *ghs_*) add_assert "redact_remote_token" "stripped" "leaked" ;;
    *redacted@* | *REDACTED*) add_assert "redact_remote_token" "stripped" "stripped" ;;
    *) add_assert "redact_remote_token" "stripped" "other" ;;
  esac
  if grep -E -q 'ghs_|x-access-token:' "$TMP/host.json" "$TMP/fixture.json"; then
    add_assert "report_has_no_token_prefix" "clean" "dirty"
  else
    add_assert "report_has_no_token_prefix" "clean" "clean"
  fi

  {
    printf '{\n'
    printf '  "schema": "hapsu.mac-env-check.v1",\n'
    printf '  "read_only": true,\n'
    printf '  "mode": "self-test",\n'
    if [ "$pass" = true ]; then
      printf '  "pass": true,\n'
    else
      printf '  "pass": false,\n'
    fi
    printf '  "os": "%s",\n' "$(json_escape "$os")"
    printf '  "assertions": [\n'
    local i count
    count=${#ASSERTS[@]}
    i=0
    while [ "$i" -lt "$count" ]; do
      printf '%s' "${ASSERTS[$i]}"
      i=$((i + 1))
      if [ "$i" -lt "$count" ]; then
        printf ',\n'
      else
        printf '\n'
      fi
    done
    printf '  ],\n'
    printf '  "host": '
    sed 's/^/  /' "$TMP/host.json" | sed '1s/^  //'
    printf ',\n'
    printf '  "fixture": '
    sed 's/^/  /' "$TMP/fixture.json" | sed '1s/^  //'
    printf '}\n'
  }
  if [ "$pass" != true ]; then
    return 2
  fi
  return 0
}

main() {
  case ${1:-} in
    "")
      reset_items
      run_all_checks
      write_report "$TMP/report.json" "check"
      cat "$TMP/report.json"
      return "$REPORT_REQUIRED_OK"
      ;;
    --self-test)
      if [ $# -ne 1 ]; then
        usage
        return 2
      fi
      self_test
      ;;
    -h | --help)
      usage
      return 0
      ;;
    *)
      usage
      return 2
      ;;
  esac
}

main "$@"
