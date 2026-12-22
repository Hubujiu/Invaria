#!/usr/bin/env bash
# Trusted checkout only. Usage: gate.sh ROOT BASE MERGE [ADDITIONAL_ROOT ...]
set -euo pipefail
# Keep Git and reports rooted in the target checkout. Load the compiler only
# from the trusted installation, even if the target has its own compiler/.
compiler=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1
test "$#" -ge 3
base="$2"
merge="$3"
[[ "$base" =~ ^([a-f0-9]{40}|[a-f0-9]{64})$ && "$merge" =~ ^([a-f0-9]{40}|[a-f0-9]{64})$ ]] || exit 2
test "$(git rev-parse HEAD)" = "$base"
test "$(git rev-parse "$merge^1")" = "$base"
git rev-parse --verify --quiet --end-of-options "$merge^2" >/dev/null
if git rev-parse --verify --quiet --end-of-options "$merge^3" >/dev/null; then
  echo 'The gate requires a two-parent merge.' >&2
  exit 2
fi
git diff --quiet --no-ext-diff --no-textconv "$base" -- compiler integrations/mcp package.json package-lock.json scripts/github

projects=("$1" "${@:4}")
review=false
blocked=0
# Code that will enforce the next PR must itself be reviewed. Use pathspecs
# fixed by the trusted base, and keep this review separate from project verdicts.
if [[ -L output || -L output/review || -e output/review ]]; then
  echo 'The gate requires a clean output/review directory in the trusted checkout.' >&2
  exit 2
fi
umask 077
mkdir -p output/review
if [[ -n "$(git ls-files -- ':(glob)**/.invaria' ':(glob)**/.invaria/**')" ]]; then
  echo 'Do not commit the local analyzer cache (.invaria).' >&2
  exit 2
fi
git diff --no-ext-diff --no-textconv --name-only --no-renames "$base" "$merge" -- \
  .github/workflows .github/actions .github/CODEOWNERS CODEOWNERS docs/CODEOWNERS \
  compiler integrations package.json package-lock.json .npmrc .gitattributes .gitignore .gitmodules scripts/github \
  ':(glob)**/invaria.json' \
  ':(glob)**/invaria.analysis.json' ':(glob)**/invaria.bindings.json' ':(glob)**/invaria.resolutions.json' \
  docs/gate/evidence docs/schema-v3.json \
  >output/review/trusted-changes.txt
if [[ -s output/review/trusted-changes.txt ]]; then
  echo 'Trusted gate inputs changed. Independent review required.' >&2
  review=true
fi
node "$compiler/scope.mjs" "$base" "$merge" "${projects[@]}" >output/review/scope-changes.txt || exit 2
if [[ -s output/review/scope-changes.txt ]]; then
  echo 'Changed code or build inputs outside selected source directories. Independent review required.' >&2
  review=true
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '### Invaria · 需独立复核\n\n分析范围之外有 %d 个源码、构建输入或可执行文件变更。见 `scope-changes.txt`。请核对是否需扩展受信分析目录。\n\n' \
      "$(wc -l <output/review/scope-changes.txt)" >>"$GITHUB_STEP_SUMMARY"
  fi
fi
for i in "${!projects[@]}"; do
  root="${projects[$i]}"
  out=output/review
  if [[ "${#projects[@]}" -gt 1 ]]; then out="$out/$i-$(basename -- "$root")"; fi
  mkdir -p "$out"
  # Only the trusted checkout supplies the initial policy. Never inherit a
  # previously installed plugin or the local analyzer's decisions in CI.
  if [[ -e "$root/.invaria" || -L "$root/.invaria" ]]; then
    echo "The CI gate requires fresh analyzer state in $root." >&2
    exit 2
  fi
  git -C "$root" cat-file -e "$base:./invaria.json" || exit 2
  git -C "$root" diff --quiet --no-ext-diff --no-textconv "$base" -- invaria.json || exit 2
  node "$compiler/cli.mjs" policy import --root "$root" >/dev/null || exit 2
  # An explicit, trusted workflow setting can restore reviewed decisions.
  # Read the archive and its evidence from the base Git objects only. Never
  # generate new approvals from declarations in either side of the PR.
  case "${INVARIA_USE_BASE_RESOLUTIONS:-false}" in
    true)
      node "$compiler/cli.mjs" sync --root "$root" --ref "$base" --src "${INVARIA_SOURCES:-src}" >/dev/null || exit 2
      node "$compiler/cli.mjs" resolutions import --root "$root" --ref "$base" >"$out/base-resolutions.json" || exit 2
      ;;
    false) ;;
    *) echo 'INVARIA_USE_BASE_RESOLUTIONS must be true or false.' >&2; exit 2 ;;
  esac
  rc=0
  node "$compiler/cli.mjs" pr --root "$root" --base "$base" --head "$merge" \
    --src "${INVARIA_SOURCES:-src}" --prefix "$root" --out "$PWD/$out" >"$out/verdict.json" || rc=$?
  if [[ "$rc" != 0 && "$rc" != 1 ]]; then
    echo "Invaria could not analyze $root." >&2
    blocked=2
    continue
  fi
  verdict=$(node --input-type=module - "$base" "$merge" "$rc" "$out" <<'JS'
import fs from 'node:fs'
import assert from 'node:assert/strict'
const [base,head,rc,out] = process.argv.slice(2)
const {review,policySource,verdict} = JSON.parse(fs.readFileSync(out+'/verdict.json'))
assert.equal(policySource,'internal')
assert.equal(review.base.revision,base)
assert.equal(review.head.revision,head)
assert.equal(review.verdict,verdict)
assert(['pass','review','blocked'].includes(verdict))
assert.equal(Number(rc),verdict==='blocked' ? 1 : 0)
console.log(verdict)
JS
  ) || exit 2
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    cat "$out/report.md" >>"$GITHUB_STEP_SUMMARY"
    printf '\n' >>"$GITHUB_STEP_SUMMARY"
  fi
  case "$verdict" in
    pass) ;;
    review) review=true ;;
    blocked) echo "Invaria blocked $root. Inspect the review artifact." >&2; if [[ "$blocked" == 0 ]]; then blocked=1; fi ;;
    *) exit 2 ;;
  esac
done
if [[ "$blocked" != 0 ]]; then exit "$blocked"; fi
echo "review=$review" >> "${GITHUB_OUTPUT:?}"
