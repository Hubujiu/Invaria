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
git diff --quiet --no-ext-diff --no-textconv "$base" -- compiler package.json package-lock.json vendor skills/invaria-flow/scripts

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
if [[ -n "$(git ls-tree --name-only "$merge" -- .invaria)" ]]; then
  echo 'Do not commit the local analyzer cache (.invaria).' >&2
  exit 2
fi
git diff --no-ext-diff --no-textconv --name-only --no-renames "$base" "$merge" -- \
  .github/workflows .github/actions .github/CODEOWNERS CODEOWNERS docs/CODEOWNERS \
  compiler integrations package.json package-lock.json .npmrc .gitattributes .gitignore .gitmodules vendor \
  skills/invaria-flow/scripts ':(glob)**/guide.json' ':(glob)**/invaria.json' \
  ':(glob)**/invaria.analysis.json' ':(glob)**/invaria.tests/**' docs/gate/evidence \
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
  rc=0
  node "$compiler/cli.mjs" pr --root "$root" --base "$base" --head "$merge" \
    --sources "${INVARIA_SOURCES:-src}" \
    --prefix "$root" --out "$out" >/dev/null || rc=$?
  if [[ "$rc" =~ ^(0|1|3)$ ]]; then
    verified=0
    node "$compiler/cli.mjs" verify "$out" >/dev/null || verified=$?
    if [[ "$verified" != "$rc" ]]; then echo 'Report verification failed.' >&2; exit 2; fi
    if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then cat "$out/summary.md" >>"$GITHUB_STEP_SUMMARY"; fi
  fi
  case "$rc" in
    0) ;;
    3) review=true ;;
    1) echo "Invaria blocked $root. Inspect the review artifact." >&2; if [[ "$blocked" == 0 ]]; then blocked=1; fi ;;
    *) echo "Invaria could not analyze $root. See the tool error." >&2; blocked=2 ;;
  esac
done
if [[ "$blocked" != 0 ]]; then exit "$blocked"; fi
echo "review=$review" >> "${GITHUB_OUTPUT:?}"
