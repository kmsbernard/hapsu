#!/usr/bin/env bash
# Point Node at .nvmrc and pnpm at packageManager. Installs nothing else:
# no Xcode, no Android SDK, no nvm, no fnm, no Maestro.
# Default is dry-run. --apply runs the printed commands.
# The first real run is a tool install and needs maintainer approval (brief amendment 15).
# This script does not ask for that approval and does not record it.
# Bash 3.2 and newer.

set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../../../.." && pwd)
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

usage() {
  cat <<'EOF' >&2
usage: bootstrap.sh [--dry-run | --apply]

Default is --dry-run: print the Node and pnpm commands and run none.
--apply runs them. It installs nothing except the Node version named by
.nvmrc (through nvm or fnm, whichever is already installed) and the pnpm
version named by packageManager (corepack prepare --activate).
EOF
}

MODE=dry-run
SAW_DRY=0
SAW_APPLY=0
while [ $# -gt 0 ]; do
  case $1 in
    --dry-run)
      SAW_DRY=1
      MODE=dry-run
      ;;
    --apply)
      SAW_APPLY=1
      MODE=apply
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage
      exit 2
      ;;
  esac
  shift
done
if [ "$SAW_DRY" -eq 1 ] && [ "$SAW_APPLY" -eq 1 ]; then
  echo "bootstrap: pass only one of --dry-run or --apply" >&2
  exit 2
fi

if ! pins_load "$REPO_ROOT"; then
  echo "bootstrap: could not read .nvmrc and packageManager from $REPO_ROOT" >&2
  exit 1
fi

case $PINS_PNPM_VERSION in
  *[!0-9A-Za-z.+-]*)
    echo "bootstrap: refusing packageManager version $PINS_PNPM_VERSION" >&2
    exit 1
    ;;
esac

PIN_FLOOR=$(pin_as_version "$PINS_NVMRC")
set +e
engines_satisfied "$PIN_FLOOR" "$PINS_ENGINES"
FLOOR_RC=$?
set -e
if [ "$FLOOR_RC" -ne 0 ]; then
  echo "bootstrap: .nvmrc $PINS_NVMRC does not satisfy engines.node $PINS_ENGINES" >&2
  echo "bootstrap: this script will not install a different Node to paper over that" >&2
  exit 1
fi

field() {
  local line=$1 n=$2
  printf '%s' "$line" | awk -F '\t' -v n="$n" '{ print $n }'
}

NODE_LINE=$(pins_classify_node)
PNPM_LINE=$(pins_classify_pnpm)
NODE_STATUS=$(field "$NODE_LINE" 1)
PNPM_STATUS=$(field "$PNPM_LINE" 1)

NEED_NODE=0
NEED_PNPM=0
if [ "$NODE_STATUS" != "ok" ]; then
  NEED_NODE=1
fi
if [ "$PNPM_STATUS" != "ok" ]; then
  NEED_PNPM=1
fi

MANAGER=none
NVM_SH=${NVM_DIR:-$HOME/.nvm}/nvm.sh
if command -v fnm >/dev/null 2>&1; then
  MANAGER=fnm
elif [ -s "$NVM_SH" ]; then
  MANAGER=nvm
elif [ -s "$HOME/.nvm/nvm.sh" ]; then
  NVM_SH=$HOME/.nvm/nvm.sh
  MANAGER=nvm
fi

quoted() {
  printf '%q' "$1"
}

run_cmd() {
  printf '+ %s\n' "$1"
  if [ "$MODE" = "apply" ]; then
    eval "$1"
  fi
}

echo "bootstrap: mode=$MODE"
echo "bootstrap: repo=$REPO_ROOT"
echo "bootstrap: .nvmrc=$PINS_NVMRC"
echo "bootstrap: engines.node=$PINS_ENGINES"
echo "bootstrap: packageManager=$PINS_PACKAGE_MANAGER"
echo "bootstrap: node=$NODE_STATUS ($(field "$NODE_LINE" 3))"
echo "bootstrap: pnpm=$PNPM_STATUS ($(field "$PNPM_LINE" 3))"
echo "bootstrap: version_manager=$MANAGER"
if [ "$MODE" = "dry-run" ]; then
  echo "bootstrap: dry-run is the default. No command will be executed."
  echo "bootstrap: --apply changes Node and pnpm only. The first real run needs maintainer approval (tool install, brief amendment 15). This script does not ask."
else
  echo "bootstrap: APPLY. Changing Node and pnpm. Nothing else will be installed."
fi

if [ "$NEED_NODE" -eq 0 ] && [ "$NEED_PNPM" -eq 0 ]; then
  echo "bootstrap: pins already satisfied; no commands."
  exit 0
fi

if [ "$NEED_NODE" -eq 1 ] && [ "$MANAGER" = "none" ]; then
  echo "bootstrap: neither fnm nor nvm is installed. This script does not install them."
  echo "bootstrap: --apply would stop here."
  echo "bootstrap: once a version manager is present, from the repo root:"
  echo "# fnm, if that is the one installed"
  echo "+ cd $(quoted "$REPO_ROOT")"
  echo '+ eval "$(fnm env --shell bash)"'
  echo "+ fnm install $(quoted "$PINS_NVMRC")"
  echo "+ fnm use $(quoted "$PINS_NVMRC")"
  echo "+ hash -r"
  echo "# nvm, if that is the one installed"
  echo "+ cd $(quoted "$REPO_ROOT")"
  echo "+ . $(quoted "$HOME/.nvm/nvm.sh")"
  echo "+ nvm install $(quoted "$PINS_NVMRC")"
  echo "+ nvm use $(quoted "$PINS_NVMRC")"
  echo "+ hash -r"
  echo "+ corepack enable"
  echo "+ corepack prepare pnpm@$(quoted "$PINS_PNPM_VERSION") --activate"
  echo "+ hash -r"
  if [ "$MODE" = "apply" ]; then
    exit 1
  fi
  exit 0
fi

if [ "$NEED_NODE" -eq 1 ]; then
  run_cmd "cd $(quoted "$REPO_ROOT")"
  if [ "$MANAGER" = "fnm" ]; then
    run_cmd 'eval "$(fnm env --shell bash)"'
    run_cmd "fnm install $(quoted "$PINS_NVMRC")"
    run_cmd "fnm use $(quoted "$PINS_NVMRC")"
  else
    run_cmd ". $(quoted "$NVM_SH")"
    run_cmd "nvm install $(quoted "$PINS_NVMRC")"
    run_cmd "nvm use $(quoted "$PINS_NVMRC")"
  fi
  run_cmd "hash -r"
fi

# A Node switch lands in a toolchain whose corepack has not activated this
# pnpm yet. Prepare whenever Node changes or pnpm is not already the pin.
# corepack prepare is the repair for a cache miss such as "Cannot find pnpm@<version>".
if [ "$NEED_NODE" -eq 1 ] || [ "$NEED_PNPM" -eq 1 ]; then
  if [ "$NEED_NODE" -eq 0 ]; then
    run_cmd "cd $(quoted "$REPO_ROOT")"
  fi
  run_cmd "corepack enable"
  run_cmd "corepack prepare pnpm@$(quoted "$PINS_PNPM_VERSION") --activate"
  run_cmd "hash -r"
fi

if [ "$MODE" = "dry-run" ]; then
  echo "bootstrap: dry-run complete. Nothing was changed."
fi
