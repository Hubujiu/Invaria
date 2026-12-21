// Reproducible workloads, observational timings. No timing enters a verdict.
import { performance } from 'node:perf_hooks'
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { review } from '../pr.mjs'
import { verdict } from '../verdict.mjs'
import { hash, json, snapshot } from '../snapshot.mjs'
import { route } from '../route.mjs'
import { warehouse } from './warehouse.mjs'
import { fixture } from './boundary-cases.mjs'
import { root } from './fixture.mjs'

const temp=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-perf-'))
const out=path.join(root,'output/prod')
fs.mkdirSync(out,{recursive:true})
const evidence={node:process.version,platform:process.platform,arch:process.arch,tests:[]}
function observe(name, before, after, entity, operation) {
  function run(incremental) {
    const groups=[]
    const now=performance.now()
    const model=review(before,after,{incremental,onGroup:g=>groups.push(g)})
    const ms=Math.round(performance.now()-now)
    assert.equal(verdict(model).exit,1)
    assert.deepEqual(model.diagnostics.map(d=>d.rule),['OWNER_WRITE'])
    const serialized=json(model)
    const start=performance.now()
    let nav
    for(let n=0;n<200;n++) nav=route(model,entity,operation)
    const routeUs=Math.round((performance.now()-start)*1000/200)
    assert(nav.includes('WRITE via')&&nav.includes('OWNER_WRITE'))
    return {ms,routeUs,sha256:hash(serialized),bytes:Buffer.byteLength(serialized),reused:groups.filter(g=>g.reused)}
  }
  // Counterbalance cache warming by testing both orders with distinct review sessions.
  const full1=run(false), inc1=run(true), inc2=run(true), full2=run(false)
  for(const row of [inc1,inc2,full2]) assert.equal(row.sha256,full1.sha256)
  const mean=(a,b)=>Math.round((a.ms+b.ms)/2)
  evidence.tests.push({name,files:Object.keys(after.sources).length, fullMs:[full1.ms,full2.ms],incrementalMs:[inc1.ms,inc2.ms],
    fullMeanMs:mean(full1,full2),incrementalMeanMs:mean(inc1,inc2),reusedGroups:inc2.reused.length,
    reusedFiles:inc2.reused.reduce((sum,row)=>sum+row.files,0),meanRouteUs:inc2.routeUs,
    modelBytes:inc2.bytes,modelSha256:inc2.sha256})
  console.log(name,JSON.stringify(evidence.tests.at(-1)))
}
try {
  const folder=path.join(temp,'warehouse')
  const { violations }=warehouse(folder)
  const file='src/orders/returning.py'
  assert(violations[file])
  for(const count of [0,1200]) {
    if(count){
      for(let i=0;i<count;i++) {
        const body="import {Reserve} from '../inventory/web.js'\nexport function order"+i+"(){ return Reserve('tea',1) }\n"
        fs.writeFileSync(path.join(folder,'src/orders','batch'+i+'.ts'),body)
      }
    }
    const before=snapshot(folder)
    const current=fs.readFileSync(path.join(folder,file),'utf8')
    fs.writeFileSync(path.join(folder,file),violations[file])
    const after=snapshot(folder)
    fs.writeFileSync(path.join(folder,file),current)
    observe(count?'mixed + 1200 TypeScript callers':'mixed',before,after,'quarantine','Receive')
  }
  for(const name of ['native','dispatch','sqlalchemy','jdbc']) {
    const {input,file,bad}=fixture(name)
    const after={...input,sources:{...input.sources,[file]:bad}}
    observe(name,input,after,'stock','Reserve')
  }
  fs.writeFileSync(path.join(out,'benchmark.json'),json(evidence))
} finally { fs.rmSync(temp,{recursive:true,force:true}) }
