#!/usr/bin/env bash
set -euo pipefail

# Local checks compare tracked edits to HEAD. CI checks the proposed commits.
protected=(AGENTS.md .github/workflows 'tsconfig*.json' '*/tsconfig*.json'
  'eslint*' '*/eslint*' '*/eslint/*' '.prettier*' '*/.prettier*'
  'bunfig.toml' '*/bunfig.toml' 'scripts/check-*' 'scripts/test-*'
  scripts/ci-plan.ts scripts/build-ace-types.ts scripts/graph-test-prerequisite.ts
  apps/neuve-cli/scripts/check-receipt.ts)
scripts='^[[:space:]]*"(check|typecheck|lint|test|format|build:ace-types)(:[^"]+)?"[[:space:]]*:'

check_change() {
  local instruction=$1
  shift
  if git diff --quiet --no-renames "$@" -- "${protected[@]}" &&
     git diff --quiet --no-renames -G "$scripts" "$@" -- package.json '*/package.json'; then
    return
  else
    local status=$?
    if (( status != 1 )); then exit "$status"; fi
  fi
  if ! [[ "$instruction" =~ [^[:space:]] ]]; then
    echo "Validation changed ($*). Direct owner instruction required. See docs/ci-gates.md." >&2
    exit 1
  fi
}

# Only the generated router may opt out of type checking and linting.
if git grep -nE '^[[:space:]]*(//|/[*]|[*])[[:space:]]*(@ts-(ignore|nocheck)|eslint-disable)' ${2:+"$2"} -- \
  '*.ts' '*.tsx' '*.js' '*.jsx' ':!apps/neuve-web/apps/web/src/routeTree.gen.ts'; then
  echo "Fix the diagnostic instead of disabling validation." >&2
  exit 1
else
  status=$?
  if (( status != 1 )); then exit "$status"; fi
fi

if (( $# == 0 )); then
  check_change "${OWNER_INSTRUCTION:-}" HEAD
else
  commits=$(git rev-list --no-merges "$1..$2")
  for commit in $commits; do
    check_change "$(git show -s --format='%(trailers:key=Owner-Instruction,valueonly)' "$commit")" "$commit^" "$commit"
  done
fi
