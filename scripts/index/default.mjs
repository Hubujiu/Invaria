// Compare the unchanged default path to a frozen light checkout, independently of index gains.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { snapshot } from '../../src/snapshot.mjs'
import { cli,root,stats } from './meter.mjs'

const {values:{lite,samples,saleor}} = parseArgs({options:{lite:{type:'string'},samples:{type:'string'},saleor:{type:'string'}}})
assert(lite && samples && saleor,'Pass --lite --samples --saleor')
const read = file => JSON.parse(fs.readFileSync(join(lite,file)))
const pack = cwd => JSON.parse(execFileSync('npm',['pack','--ignore-scripts','--dry-run','--json'],{cwd}))[0]
const original = pack(lite), current = pack(root)
assert.equal(current.integrity,original.integrity)
assert(!current.files.some(f=>f.path.startsWith('src/index/')))
const output = {node:process.version,pack:current.integrity,bytes:current.size,pass:true}

function compare(name,windows,rounds=1) {
  const cases = Array(rounds).fill(windows).flat()
  const pair = [[],[]]
  let bytes = 0
  assert(cases.length >= 30)
  for (const [i,args] of cases.entries()) {
    const swap = (i % windows.length + Math.floor(i/windows.length)) % 2
    for (const n of swap ? [1,0] : [0,1]) pair[n].push(cli(join([lite,root][n],'src/cli.mjs'),args))
    assert.equal(pair[0][i].stdout,pair[1][i].stdout)
    bytes += Buffer.byteLength(pair[0][i].stdout)
  }
  const [before,after] = pair.map(stats)
  const pass = after.ms95 <= before.ms95*1.1 && after.peakKiB95 <= before.peakKiB95*1.1
  output[name] = {before,after,bytes,pass}
  output.pass &&= pass
  console.error(name,before.ms95,after.ms95,pass)
}

const file = 'src/inventory/index.ts'
for (const [name,args] of Object.entries({
  schema:['context','--describe'],read:['read',file,'5','--lines','8'],
  search:['search','同一订单重试','--limit','1'],
  context:['context',file+':1-12','src/inventory/balance.ts:1-12','src/ledger/index.ts:1-6']
})) compare(name,[[...args,'--root',join(root,'examples/market')]],300)

const projects = []
function review({repo,src,ref,snapshot,rows}) {
  const ranges = [...new Set(rows.slice(0,4).flatMap(r=>r.evidence))]
  projects.push(['context',...ranges,'--root',join(samples,repo.split('/')[1]),'--src',src,'--ref',ref,'--snapshot',snapshot])
}
for (const suite of ['resources','dispatch']) read('docs/evaluation/'+suite+'.review.json').forEach(review)
const holdout = read('docs/gate/evidence/release-holdout/projects.json')
for (const [i,row] of read('docs/evaluation/ai-review.json').entries()) {
  const {repo,rev:ref,focus:[src]} = holdout[i]
  assert.equal(row.repo,repo)
  review({...row,src,ref,rows:row.rows.map(r=>({evidence:[row.declaration,...r.evidence].map(n=>src+':'+n)}))})
}
assert.equal(projects.length,43)
compare('projects',projects,6)

const sample = read('test/saleor/may-write-sites.json')
const scope = {src:'saleor',ref:sample.saleor,include:'**/*.py',exclude:'**/{test,tests,migrations}/**'}
const id = snapshot(saleor,scope).meta.snapshot
const batches = []
for (let i=0;i<sample.sites.length;i+=4) {
  const ranges = sample.sites.slice(i,i+4).map(({site:s})=>s.file+':'+s.line+'-'+s.end)
  batches.push(['context',...ranges,'--root',saleor,'--snapshot',id,...Object.entries(scope).flatMap(([k,v])=>['--'+k,v])])
}
assert.equal(batches.length,56)
compare('saleor',batches,6)
console.log(JSON.stringify(output,null,2))
assert(output.pass,'Default path exceeded P95 budget')
