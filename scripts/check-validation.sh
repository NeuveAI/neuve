#!/usr/bin/env bash
set -euo pipefail

# Local checks compare tracked edits to HEAD. CI checks the proposed commits.
protected=(AGENTS.md CONSTITUTION.md CONTRIBUTING.md docs/ci-gates.md .github/workflows .github/actions
  'tsconfig*.json' '*/tsconfig*.json'
  'eslint*' '*/eslint*' '*/eslint/*' '.prettier*' '*/.prettier*'
  'bunfig.toml' '*/bunfig.toml' 'scripts/check-*' 'scripts/test-*'
  scripts/ci-plan.ts scripts/build-ace-types.ts scripts/graph-test-prerequisite.ts
  scripts/release/case-shard.ts apps/neuve-cli/scripts/check-receipt.ts
  apps/app/browser/limits.ts apps/desktop/scripts/ci.ts)
scripts='"(check|typecheck|lint|test|format|build:ace-types)(:[^"]+)?"[[:space:]]*:'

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

tree=${2:-}
reject_match() {
  local pattern=$1 message=$2
  shift 2
  if git grep -m 1 -nE "$pattern" ${tree:+"$tree"} -- "$@"; then
    echo "$message" >&2
    exit 1
  else
    local status=$?
    if (( status != 1 )); then exit "$status"; fi
  fi
}

patch_message="Never patch dependencies. Use their public API or a small adapter in Neuve."
reject_match '"patchedDependencies"|patch-package|bun[[:space:]]+patch([[:space:]]|")' "$patch_message" \
  package.json '*/package.json' bun.lock '*/bun.lock'
reject_match '^' "$patch_message" 'patches/*.patch' '*/patches/*.patch'

reject_directive() {
  local pattern=$1
  shift
  reject_match "^[[:space:]]*(//|/[*]|[*])[[:space:]]*($pattern)" \
    "Fix the diagnostic instead of disabling validation." \
    '*.ts' '*.tsx' '*.js' '*.jsx' ':!apps/neuve-web/apps/web/src/routeTree.gen.ts' "$@"
}

reject_directive '@ts-(ignore|nocheck)|eslint-disable'
# Negative type tests must fail if the expected diagnostic disappears.
reject_directive '@ts-expect-error' ':!*/tests/*' ':!tests/*' ':!*.test.ts' ':!*.test.tsx'

if (( $# == 0 )); then
  check_change "${OWNER_INSTRUCTION:-}" HEAD
else
  commits=$(git rev-list --no-merges "$1..$2")
  for commit in $commits; do
    check_change "$(git show -s --format='%(trailers:key=Owner-Instruction,valueonly)' "$commit")" "$commit^" "$commit"
  done
fi
