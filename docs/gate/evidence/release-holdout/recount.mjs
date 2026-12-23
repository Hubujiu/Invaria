// Offline evidence appendix. Project selection and declared memory fields
// are fixed by the plan. No sampled application or model runs here.
import assert from 'node:assert/strict'
import {dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {digest,json} from '../../../../compiler/core/util.mjs'
import {population,checkBatch} from '../../../../compiler/test/generalization/population.mjs'
import {manifestReader,fetchMissing,sources} from '../../../../compiler/test/generalization/sources.mjs'
import {census} from '../../../../compiler/test/generalization/unseen/enumerate.mjs'
import {binding} from '../../../../compiler/test/generalization/storage-score.mjs'
import {agreed,outcome,counts} from '../../../../compiler/test/generalization/outcomes.mjs'

const {values:{root,fetch}}=parseArgs({options:{root:{type:'string'},fetch:{type:'boolean'}}})
const folder=dirname(fileURLToPath(import.meta.url)), read=manifestReader(folder)
const plan=read('plan.json'), entries=population(folder,true)
const prediction=read('predictions.json'), metadata=read('metadata.json')
const votes=[read('vote-A.json'),read('vote-B.json')]
for (const list of [entries,metadata.projects,prediction.projects,...votes])
  assert.equal(list.length,plan.samples.length)
assert.equal(metadata.predictions,digest(prediction))
assert(prediction.operations && prediction.deferred)
assert(!fetch || root,'Pass --root with --fetch')
const projects=entries.map(e=>e.project)
if (fetch) fetchMissing(projects,root)
if (root) assert.deepEqual(census(projects,root,plan.cohort),read('sites.json'))

function assess(label,kind) {
  if (label==='none') return 'no'
  if (label==='unknown') return label
  if (kind==='write' && label==='initial') return label
  assert(['direct','indirect','both'].includes(label))
  return 'yes'
}

const records=entries.map(({project,identity,sites},i)=>{
  const [repo,lang,file,owner,member]=plan.samples[i]
  const {cohort,rev}=project
  assert.deepEqual([project.repo,project.lang,project.focus,project.subjects,cohort],
    [repo,lang,[file],{[file]:[owner]},plan.cohort])
  assert.deepEqual(Object.keys(project.files),[file])
  const batch=prediction.projects[i], details=metadata.projects[i]
  checkBatch(batch,identity,sites)
  for (const [key,value] of Object.entries(identity)) assert.equal(details[key],value)
  const length=root?sources(project,root)[file].split(/\r?\n/).length:Infinity
  const valid=n=>Number.isSafeInteger(n) && n>0 && n<=length
  const pair=votes.map(v=>v[i])
  for (const {repo:name,line,field,rows} of pair) {
    assert.deepEqual([name,field,rows.length],[repo,member,sites.length])
    assert(valid(line))
  }
  const same=pair[0].line===pair[1].line
  const declarations=same?[{file,owner,member,line:pair[0].line}]:[]
  const exact=address=>binding(address,'memory',{declarations},details)==='target'
  const matched=details.declarations.filter(d=>exact(d.address))
  const items=[]
  for (const [site,{name,line}] of sites.entries()) {
    const row=batch.rows[site], reviews=pair.map(v=>v.rows[site])
    for (const review of reviews) {
      assert.deepEqual([review.name,review.line],[name,line])
      assert(review.evidence.length && review.evidence.every(valid) && review.reason.trim())
    }
    for (const kind of ['read','write']) {
      const sides=reviews.map(v=>assess(v[kind],kind))
      const truth=sides.includes('unknown')?'unknown':agreed(...sides)
      const find=key=>matched.length===1 && row[key]?.find(r=>r.kind===kind && exact(r.target))
      const confirmed=find('confirmed'), possible=find('possible'), later=find('deferred')
      const proof=confirmed || possible
      items.push(outcome(kind,site,truth,confirmed,possible,{name,line,
        ...(row.complete && !row.truncated && {complete:true}),
        ...(proof && {path:proof.path}),...(later && {deferred:later.path})}))
    }
  }
  return {repo,rev,file,owner,member,sites:sites.length,matched:batch.rows.filter(row=>row.declaration).length,
    errors:batch.errors,addresses:matched.map(d=>d.address),counts:counts(items),items}
})
const all=records.flatMap(p=>p.items)
process.stdout.write(json({engine:plan.engine,counts:counts(all),projects:records}))
