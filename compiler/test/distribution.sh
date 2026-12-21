#!/usr/bin/env bash
# Run in a fresh network namespace on Linux, against a trusted release directory.
# Usage: unshare -Ucn bash compiler/test/distribution.sh output [--full|--full-runtime]
set -euo pipefail
[[ $# -le 2 && ( $# -lt 2 || $2 == --full || $2 == --full-runtime ) ]] || exit 2
release=$(cd "${1:-output}" && pwd -P)
if [[ -z "${INVARIA_GO:-}" && -x .invaria/go/bin/go ]]; then
  export INVARIA_GO="$(pwd -P)/.invaria/go/bin/go"
fi
# Report missing replay tools before unpacking archives or running slow checks.
if [[ -n ${2:-} ]]; then
  missing=()
  required=(cc c++ nm rustc cargo mcs mono)
  if [[ $2 == --full-runtime ]]; then
    required+=(php ruby kotlinc kotlin scalac scala swiftc lua dart)
  fi
  for cmd in "${required[@]}"; do
    command -v "$cmd" >/dev/null || missing+=("$cmd")
  done
  if (( ${#missing[@]} )); then
    printf 'Missing %s runtime tools: %s\n' "$2" "${missing[*]}" >&2
    exit 2
  fi
fi
node_exe=$(command -v node)
work=$(mktemp -d)
cleanup_distribution() { python3 -I -c 'import shutil,sys; shutil.rmtree(sys.argv[1])' "$work"; }
trap cleanup_distribution EXIT
unset NODE_PATH NODE_OPTIONS PYTHONPATH VIRTUAL_ENV INVARIA_ASSETS
export HOME="$work/home" XDG_CACHE_HOME="$work/cache" npm_config_cache="$work/npm" npm_config_offline=true
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
mkdir -p "$HOME"
cd "$release"
sha256sum --quiet --check Invaria-16.sha256
for archive in Invaria-16.zip Invaria-16-reader.zip; do
  unzip -q "$archive" -d "$work"
done
dist="$work/Invaria"
cd "$dist"
sha256sum --quiet --check SHA256SUMS
cmp "$release/Invaria-16.html" Invaria-16.html
archive="invaria-$("$node_exe" -p 'require("./package.json").version').tgz"
cmp "$release/$archive" "./$archive"
grep -Fq '](docs/gate/boundaries.md#数据库框架实测)' README.md
grep -Fxq '## 数据库框架实测' docs/gate/boundaries.md
cd "$work/Invaria-16-reader"
sha256sum --quiet --check SHA256SUMS
echo 'PASS archives, internal checksums, CLI and standalone HTML'
run_reader() {
  local status=$1 actual=0
  shift
  PATH=/no/tools "$node_exe" cli.mjs "$@" >"$work/result" 2>"$work/err" || actual=$?
  if [[ $actual != "$status" ]]; then
    cat "$work/err" >&2
    printf 'Expected %s, got %s for %s\n' "$status" "$actual" "$*" >&2
    exit 1
  fi
}
for id in warehouse interop bridge hybrid django sqlite cgo native dispatch sqlalchemy jdbc; do
  good="$id.json" bad="$id-pr.json" ref=route entity=stock entry=Reserve
  if [[ $id == warehouse ]]; then
    good=model.json bad=pr.json ref=bulk entity=bulk entry=ReserveBulk
  elif [[ $id == interop ]]; then
    bad=bypass.json
  fi
  run_reader 0 route "$entity" "$entry" --model "$good"
  cmp "$work/result" "$dist/reports/$id/$ref.txt"
  run_reader 1 route "$entity" "$entry" --model "$bad"
  run_reader 1 findings --model "$bad"
  finding=$("$node_exe" -p "JSON.parse(require('node:fs').readFileSync(process.argv[1])).rows[0].id" "$work/result")
  run_reader 1 explain "$finding" --model "$bad"
  echo "PASS $id reader, matching route, blocked PR and explanation"
done
run_reader 1 route stock Reserve --model native-pr.json --variant fast
cmp "$work/result" "$dist/reports/native/fast.txt"
run_reader 1 refs stock --model native-pr.json --variant fast --kind write --module catalog
"$node_exe" -e '
  const data = JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"))
  require("node:assert/strict").deepEqual(data.rows.map(r=>[r.file,r.line,r.column,r.proof.detail,r.findings.length]),
    [["src/catalog/available.c",6,5,"DEBIT",1]])' "$work/result"
run_reader 1 refs stock --model native-pr.json --variant default --kind write --module catalog
grep -q '"total": 0' "$work/result"
echo 'PASS reader keeps macro evidence and build selection separate from aggregate status'
for id in native dispatch sqlalchemy jdbc; do
  run_reader 1 findings --model "$id-unknown.json"
  finding=$("$node_exe" -p "JSON.parse(require('node:fs').readFileSync(process.argv[1])).rows[0].id" "$work/result")
  run_reader 1 explain "$finding" --model "$id-unknown.json"
  "$node_exe" -e '
    const why=JSON.parse(require("node:fs").readFileSync(process.argv[1]))
    const assert=require("node:assert/strict")
    assert.equal(why.classification,"unknown")
    if(process.argv[2]==="dispatch")
      assert.deepEqual(why.rows[0].proof.candidates.map(c=>c.surface),["private","entry"])
  ' "$work/result" "$id"
done
echo 'PASS reader explains four uncertain models including public vs private candidate evidence'
run_reader 0 find --model hybrid.json
run_reader 0 read src/orders/terminal.cs 12 --model hybrid.json --lines 1
run_reader 0 impact stock --depth 4 --model hybrid.json
run_reader 0 route stock Reserve --caller src/orders/terminal.cs --locations --model hybrid.json
run_reader 2 find --model hybrid.json --sha256 "$(printf '%064d' 0)"
echo 'PASS Node-only reader without package dependencies, search, read, impact and pinned digest'
run_reader 0 --help
grep -q 'Invaria reader' "$work/result"
run_reader 2 check
grep -q 'full compiler' "$work/err"
run_reader 0 verify "$dist/reports/contracts/good"
run_reader 1 verify "$dist/reports/variants/fast"
run_reader 3 verify "$dist/reports/contracts/test_edit"
run_reader 0 notes --model contracts-good.json
run_reader 0 find '同一订单重试' --limit 1 --model contracts-good.json
cmp "$work/result" "$dist/reports/contracts/discovery.json"
run_reader 1 changes --model contracts-helper.json
cmp "$work/result" "$dist/reports/contracts/changes.json"
run_reader 1 contracts --model contracts-retry.json
run_reader 3 contracts --model contracts-test_edit.json
run_reader 0 contracts --model variants-good.json
run_reader 1 contracts --model variants-fast.json
"$node_exe" -e '
  const data=JSON.parse(require("node:fs").readFileSync(process.argv[1]))
  const assert=require("node:assert/strict")
  const [a,b]=[data,data.variants[0]].map(m=>m.contracts[0].verification)
  assert.deepEqual([a.state,b.variant,b.state],["passed","fast","failed"])
  assert.notEqual(a.subject,b.subject)
  assert.deepEqual(b.measurements,[null,[9,8]])
' "$work/result"
run_reader 0 search reserve --model contracts-good.json
cp "$work/result" "$work/plain"
mkdir -m 700 "$work/index"
run_reader 0 index --model contracts-good.json --index "$work/index"
run_reader 0 search reserve --model contracts-good.json --index "$work/index"
cmp "$work/result" "$work/plain"
run_reader 2 search reserve --model variants-good.json --index "$work/index"
cmp eval.html "$dist/reports/eval/index.html"
echo 'PASS reader CLI scope, signed observations, approvals, private index parity and evaluation page'
cd "$dist"
node compiler/cli.mjs verify reports/hybrid/good
npm run eval:sync
mkdir -p output/eval
cp reports/eval/{result.json,index.html,summary.md} output/eval/
npm run eval:audit
for name in index.html result.json summary.md; do
  printf '\n' >>"output/eval/$name"
  if node compiler/eval/run.mjs --audit >"$work/stale-eval" 2>&1 ||
      ! grep -Fq "Stale evaluation output $name" "$work/stale-eval"; then
    echo "Evaluation audit failed to reject a modified $name" >&2
    exit 1
  fi
  cp "reports/eval/$name" "output/eval/$name"
done
cp compiler/route.mjs "$work/route.mjs"
printf '\n' >>compiler/route.mjs
if python3 -I compiler/release.py --cli-only --out "$work/rejected" >"$work/stale-input" 2>&1 ||
    ! grep -Fq 'Stale eval inputs' "$work/stale-input" || [[ -f "$work/rejected/$archive" ]]; then
  echo 'CLI packaging failed to reject a changed implementation' >&2
  exit 1
fi
mv "$work/route.mjs" compiler/route.mjs
echo 'PASS stale evaluation dashboard, result, summary and unmeasured CLI rejected'
npm run showcase
cmp output/Invaria-16.html Invaria-16.html
node compiler/test/showcase.mjs --check
# Negative control in the temporary extraction. A stale HTML file, even
# alongside correct models, must never be accepted by the release verifier.
printf '\n' >>output/Invaria-16.html
if node compiler/test/showcase.mjs --check >"$work/stale" 2>&1 || ! grep -q 'Stale showcase' "$work/stale"; then
  echo 'Release audit failed to reject a modified HTML file' >&2
  exit 1
fi
cp Invaria-16.html output/Invaria-16.html
echo 'PASS current renderer, summaries, SARIF, gates and stale HTML negative control'
npm run test:showcase
npm run test:mcp
npm run test:mcp:tokens
cmp output/prod/mcp-tokens.json docs/gate/evidence/mcp-tokens.json
if [[ -n ${2:-} ]]; then
  python3 -I - <<'PY'
import sys
from pathlib import Path
sys.path.insert(0,str(Path('compiler').resolve()))
from release import digest,verify_measurements
evidence=Path('docs/gate/evidence/mcp-tokens.json')
models={p.parent.parent.name:digest(p) for p in Path('reports').glob('*/good/model.json')}
assert verify_measurements(evidence,models)==10
models['native']='0'*64
try:
    verify_measurements(evidence,models)
except ValueError as error:
    if 'Stale MCP evidence for native' not in str(error):
        raise
else:
    sys.exit('Release audit failed to reject stale MCP measurements')
print('PASS ten MCP model pins and stale measurement negative control')
PY
  npm run test:install -- --full
  python3 -I compiler/assets.py --out vendor
  python3 -I compiler/setup.py --offline
  npm run doctor
  npm run test:django
  npm run test:orm
  python3 -I compiler/test/native-sql-header.py
  python3 -I compiler/test/git_history.py
  if [[ $2 == --full-runtime ]]; then
    # Run only the trusted edition. Rebuild all fixed programs and compare
    # individual observations and source locations, allowing new tool versions.
    npm run test:runtime
    npm run test:runtime:boundaries
    npm run test:runtime:clients
    node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import fs from 'node:fs'
for(const [name,key] of [['language-runtime','cases'],['client-replay','rows']]){
  const read=dir=>JSON.parse(fs.readFileSync(dir+'/'+name+'.json','utf8'))
  const replay=read('output/boundary')
  const reviewed=read('docs/gate/evidence')
  assert.deepEqual(replay[key],reviewed[key],name)
  console.log('PASS',name,replay[key].length,'runtime observations and source evidence')
}
NODE
  else
    npm run test:lifetimes
    npm run test:ownership
    npm run test:python:dispatch
    npm run test:csharp
    npm run test:ts:dispatch
  fi
  npm run test:rusqlite
  npm run test:db:reports -- --live
  # Change a single observation while leaving all aggregate counts intact.
  # The evidence verifier must reject it before checking the next release.
  db_record=output/boundary/async-sqlalchemy-runtime.json
  cp "$db_record" "$work/original-record.json"
  node --input-type=module - "$db_record" <<'NODE'
import fs from 'node:fs'
const file=process.argv[2]
const data=JSON.parse(fs.readFileSync(file))
data.records[0].remaining=-1
fs.writeFileSync(file,JSON.stringify(data))
NODE
  if node compiler/test/database-reports.mjs --live >"$work/stale-db" 2>&1 ||
      ! grep -q 'probe_build' "$work/stale-db"; then
    echo 'Database observations must agree with the trusted fixture' >&2
    exit 1
  fi
  mv "$work/original-record.json" "$db_record"
  echo 'PASS stale database record negative control'
  npm run test:holdouts -- --measure
  cmp output/holdout-native/callback-cost.json docs/gate/evidence/callback-cost.json
  npm run test:workflow
  npm run test:consumer
  npm run test:bundles
  npm run verify:all
  cmp output/focused/replay.json docs/gate/evidence/focused-replay.json
  cmp output/focused/reflect-runtime.json docs/gate/evidence/focused-reflect-runtime.json
  for record in report native-report requests native-requests discovery changes; do
    cmp "output/contracts/$record.json" "docs/gate/evidence/contracts-$record.json"
  done
  echo 'PASS five additional Git histories with CLI and runtime evidence identical to the archive'
  python3 -I compiler/test/git-history-test.py
  npm run test:reports -- --reviewed
  npm run test:capacity
  node --max-old-space-size=96 compiler/test/lines.mjs
  cmp output/Invaria-16.html Invaria-16.html
  echo 'PASS full rebuild, byte-identical HTML and report audit'
  python3 -I compiler/release.py --out "$work/rebuilt"
  (cd "$work/rebuilt" && sha256sum --check "$release/Invaria-16.sha256")
  echo 'PASS reproducible CLI, reader, full ZIP and HTML from the extracted edition'
else
  npm run test:install
fi
echo 'PASS offline distribution'
