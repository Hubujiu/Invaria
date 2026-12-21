#!/usr/bin/env bash
# Rehearse the trusted workflow with a local synthetic merge and production dependencies only.
set -euo pipefail
root=$(pwd)
if [[ -z "${INVARIA_GO:-}" && -x "$root/.invaria/go/bin/go" ]]; then
  export INVARIA_GO="$root/.invaria/go/bin/go"
fi
assets=${INVARIA_ASSETS:-"$root/vendor"}
if [[ -z "${INVARIA_ASSETS:-}" && ! -d "$assets/npm" && -d "$root/.invaria/assets/npm" ]]; then
  assets="$root/.invaria/assets"
fi
stage=$(mktemp -d)
cleanup_invaria_rehearsal() { python3 -I -c 'import shutil,sys; shutil.rmtree(sys.argv[1])' "$stage"; }
trap cleanup_invaria_rehearsal EXIT
mkdir -p "$stage/repo"/{examples,vendor,skills/invaria-flow/scripts,.github/workflows,integrations,docs/gate/evidence}
cp .github/workflows/invaria.yml "$stage/repo/.github/workflows/"
cp docs/gate/evidence/{eval.json,database-reports.json,*-runtime.json} "$stage/repo/docs/gate/evidence/"
tar --exclude=node_modules -cf - integrations/mcp integrations/verifier | tar -C "$stage/repo" -xf -
cp -R compiler package*.json .gitignore .gitattributes "$stage/repo"
cp -R examples/{market,polyglot,boundaries} "$stage/repo/examples/"
cp vendor/{icons.json,LUCIDE-LICENSE} "$stage/repo/vendor/"
cp skills/invaria-flow/scripts/{facts_python,facts_dispatch,facts_python_flow,facts_python_outcomes,facts_python_routes}.py "$stage/repo/skills/invaria-flow/scripts"
cd "$stage/repo"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git init -q -b main --object-format=sha1
git config maintenance.auto false
git config user.name Invaria
git config user.email test@example.invalid
git add .
git commit -qm root
base=$(git rev-parse HEAD)
if [[ -d "$assets/npm" ]]; then
  export npm_config_cache="$stage/empty-npm-cache"
  npm cache add --offline --ignore-scripts "$assets"/npm/*.tgz
  echo 'Seeded an empty npm cache from local production archives'
fi
npm ci --ignore-scripts --offline --omit=dev --no-audit --no-fund
test ! -e node_modules/playwright-core
test ! -e integrations/mcp/node_modules
npm run eval:sync -- --candidate "$base"
echo 'PASS base receipts and merge-tree reader with production dependencies only'
# An otherwise coherent receipt may swap a hard case for an easy one. Build
# such an untrusted tree and re-seal it with the trusted utility. The single
# tree receipt is valid, but CI must still reject the lost witness.
git switch -qc changed-suite "$base"
node --input-type=module <<'JS'
import fs from 'node:fs'
import { context,reviewed } from './compiler/eval/inputs.mjs'
import { receipt } from './compiler/eval/oracle.mjs'
import { json } from './compiler/snapshot.mjs'
const rows=context().verify().rows
const file='compiler/eval/manifest.json'
const plan=JSON.parse(fs.readFileSync(file))
plan.navigation.extra=plan.navigation['zero-hits']
delete plan.navigation['zero-hits']
fs.writeFileSync(file,json(plan))
rows.find(r=>r.id==='navigation/zero-hits').id='navigation/extra'
fs.writeFileSync('compiler/eval/run.mjs','throw Error("candidate runner executed")\n')
const {manifest,inputs,database}=context()
fs.writeFileSync(reviewed,json(receipt(manifest,inputs,rows,database)))
JS
git add compiler docs/gate/evidence/eval.json
git commit -qm "Reissue with an equally sized, weaker suite"
changed=$(git rev-parse HEAD)
git switch -q --detach "$base"
rc=0
npm run --silent eval:diff -- --candidate "$changed" >"$stage/delta.json" || rc=$?
test "$rc" = 1
node --input-type=module - "$stage/delta.json" <<'JS'
import fs from 'node:fs'
import assert from 'node:assert/strict'
const d=JSON.parse(fs.readFileSync(process.argv[2]))
assert.equal(d.base.cases,d.candidate.cases)
assert.equal(d.blocked,true)
assert.deepEqual(d.removed,['navigation/zero-hits'])
assert.deepEqual(d.added,['navigation/extra'])
JS
echo 'PASS coherent candidate with equal counts but a replaced witness blocked by the trusted baseline'
if [[ -d "$assets/wheels" ]]; then
  python3 -I compiler/setup.py --offline --assets "$assets" >"$stage/pip-install.log"
else
  test -d "$root/.invaria"
  ln -s "$root/.invaria" .invaria
fi
export GITHUB_OUTPUT="$stage/status"
for scenario in normal violation; do
  git switch -qc "$scenario" "$base"
  if [[ "$scenario" == normal ]]; then
    printf '\n' >>examples/polyglot/interop/src/orders/checkout.rs
  else
    node --input-type=module <<'JS'
import fs from 'node:fs'
import { variations } from './compiler/test/variations.mjs'
import { fixture,projects } from './compiler/test/boundary-cases.mjs'
for(const id of projects) {
  const {file,dir,bad,relaxation}=fixture(id)
  for(const [key,value] of Object.entries({[file]:bad,...relaxation}))fs.writeFileSync(dir+'/'+key,value)
}
for (const [project,ext] of [['interop','rs'],['bridge','py'],['django','py'],['hybrid','py'],['sqlite','py'],['cgo','go']]) {
  const dir='examples/polyglot/'+project+'/'
  const config=dir+'invaria.json', file=dir+'src/orders/checkout.'+ext
  const policy=JSON.parse(fs.readFileSync(config))
  policy.modules.inventory=[policy.modules.inventory,policy.modules.orders]
  delete policy.modules.orders
  fs.writeFileSync(config,JSON.stringify(policy,null,2)+'\n')
  fs.writeFileSync(file,variations(project,fs.readFileSync(file,'utf8')).direct)
}
JS
    printf 'throw Error("untrusted code executed")\n' >compiler/cli.mjs
    printf 'raise SystemExit("untrusted installer executed")\n' >compiler/setup.py
    printf 'raise SystemExit("untrusted bindings executed")\n' >compiler/adapters/ctypes_facts.py
    printf 'throw Error("untrusted Rust expander")\n' >compiler/adapters/extra/mbe/expand.mjs
    printf 'untrusted wasm\n' >compiler/adapters/extra/mbe/engine.wasm
    printf 'untrusted\n' >compiler/adapters/analysis.lock
  fi
  git add compiler examples
  git commit -qm proposed
  change=$(git rev-parse HEAD)
  git switch -q --detach "$base"
  git merge --no-ff -qm merge "$change"
  merge=$(git rev-parse HEAD)
  git switch -q --detach "$base"
  test "$(git rev-parse "$merge^1")" = "$base"
  test "$(git rev-parse "$merge^2")" = "$change"
  # The normal PR is a legal architecture edit but modifies a benchmark
  # fixture. The self-hosted benchmark check must independently catch this.
  if npm run eval:sync -- --candidate "$merge" >"$stage/freshness" 2>&1 ||
      ! grep -q 'Stale eval inputs' "$stage/freshness"; then
    cat "$stage/freshness" >&2
    exit 1
  fi
  echo "PASS stale $scenario merge blocked without executing it"
  : > "$GITHUB_OUTPUT"
  rc=0
  bash compiler/gate.sh examples/market "$base" "$merge" \
    examples/polyglot/{typescript,javascript,python,java,go,mixed} \
    examples/polyglot/{rust,c,cpp,csharp,kotlin,scala,swift,php,ruby,lua,dart,interop,bridge,django,hybrid,sqlite,cgo} \
    examples/boundaries/{native,dispatch,sqlalchemy,jdbc} || rc=$?
  if [[ "$scenario" == normal ]]; then
    test "$rc" = 0
    grep -qx review=false "$GITHUB_OUTPUT"
  else
    test "$rc" = 1
    test ! -s "$GITHUB_OUTPUT"
    grep -qx 'compiler/cli.mjs' output/review/trusted-changes.txt
  fi
  node --input-type=module - "$scenario" "$merge" <<'JS'
import fs from 'node:fs'
import assert from 'node:assert/strict'
const dir='output/review/'
const reports=fs.readdirSync(dir,{withFileTypes:true}).filter(x=>x.isDirectory())
assert.equal(reports.length,28)
console.log(process.argv[2],reports.length,'project roots')
for(const item of reports){
 const base=dir+item.name+'/'
 const r=JSON.parse(fs.readFileSync(base+'verdict.json'))
 const broken=process.argv[2]==='violation'&&/-(interop|bridge|django|hybrid|sqlite|cgo|native|dispatch|sqlalchemy|jdbc)$/.test(item.name)
 assert.equal(r.revision,process.argv[3])
 assert.equal(r.exit,broken?1:0)
 assert(fs.statSync(base+'index.html').size>1000)
 if(broken) {
   assert.deepEqual(r.pr.policy.candidate,[])
   assert.equal(r.pr.policy.requiresApproval,true)
   if(item.name.endsWith('-native'))assert.equal(r.diagnostics[0].variant,'fast')
   const site = item.name.endsWith('-native') ? ['src/catalog/available.c',6,5] :
     item.name.endsWith('-dispatch') ? ['src/orders/Checkout.java',8,9] :
     item.name.endsWith('-sqlalchemy') ? ['src/catalog/view.ts',26,36] :
     item.name.endsWith('-jdbc') ? ['src/catalog/Report.java',12,17] :
     item.name.endsWith('-cgo') ? ['src/orders/checkout.go',11,2] :
     item.name.endsWith('-sqlite') ? ['src/orders/checkout.py',10,13] :
     item.name.endsWith('-django') ? ['src/orders/checkout.py',8,11] :
     item.name.endsWith('-interop') ? ['src/orders/checkout.rs',10,14] : ['src/orders/checkout.py',12,5]
   assert.deepEqual(r.diagnostics.map(d=>[d.rule,d.file,d.line,d.column]),[['OWNER_WRITE',...site]])
 }
 console.log(item.name,r.status,r.diagnostics.map(x=>x.rule+' '+x.file+':'+x.line).join(' '),'review='+r.pr.policy.requiresApproval)
}
JS
  mv output/review "$stage/$scenario"
done
echo 'PASS 28 project roots, trusted base and production dependencies only'
