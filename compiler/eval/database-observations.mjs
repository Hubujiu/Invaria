// Historical results are an independent, frozen cohort. An improved ratio on
// new samples cannot conceal lost precision or a changed SQL operation on it.
import assert from 'node:assert/strict'
import { compare,hash } from '../snapshot.mjs'

export function attempts(operation) {
  return /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/.test(operation)
}

function observedRuntime(row) {
  // When present, operation describes this table only. E.g. a query can
  // affect a second database without changing protected inventory.
  const operation=row.operation??row.sql.map(s=>s.trim().split(/\s+/)[0].toUpperCase()).join(' ')
  const runtime={operation,remaining:row.remaining}
  assert(typeof operation==='string' && /^(?:(?:INSERT|UPDATE|DELETE|REPLACE|SELECT)(?: |$))*$/.test(operation))
  assert(runtime.remaining===null || Number.isSafeInteger(runtime.remaining))
  for(const key of ['sql','hook','rows','otherConnection','archive','reserved','prepared'])
    if(Object.hasOwn(row,key))runtime[key]=row[key]
  return runtime
}

const counts=()=>({cases:0,writes:0,preciseWrites:0,uncertainWrites:0,nonWrites:0,reviewNonWrites:0})
export function summarize(rows) {
  const groups=new Map(),totals=counts()
  for(const {id,observed:o,runtime} of rows){
    if(!id.startsWith('database/'))continue
    const suite=id.split('/')[1]
    if(!groups.has(suite))groups.set(suite,counts())
    const write=attempts(runtime.operation)
    const rules=o.gate.map(g=>typeof g==='string'?g:g[0])
    const writes=o.sites.filter(s=>s[0]==='write')
    const review=o.classification==='review'
    // Check every event against the claimed resolution, not just totals.
    // A changed receipt cannot turn an actual write into a passing read.
    if(review) {
      assert(rules.length && rules.every(k=>['UNRESOLVED','UNCERTAIN'].includes(k)),id)
      assert.equal(writes.length,0,id)
    }else if(write){
      assert.equal(o.classification,'write',id)
      assert.deepEqual(rules,['OWNER_WRITE'],id)
      assert.equal(writes.length,1,id)
      assert(writes[0][2]>0 && writes[0][3]>0,id)
    }else{
      assert.equal(o.classification,o.sites.length?'read':'none',id)
      assert(o.sites.every(s=>s[0]==='read'),id)
      assert.equal(rules.length,0,id)
    }
    for(const s of [groups.get(suite),totals]){
      s.cases++
      if(write) {
        s.writes++
        if(review)s.uncertainWrites++
        else s.preciseWrites++
      }else{
        s.nonWrites++
        if(review)s.reviewNonWrites++
      }
    }
  }
  return {groups,totals}
}

export function databaseCases(baseline,groups,totals,suites) {
  const expected={},runtime={},changed=[]
  let precise=0,reviewNonWrites=0,existing=0
  for(const [name,suite] of Object.entries(baseline.suites)) {
    const prior=new Map()
    for(const [kind,ids] of Object.entries(suite.group))for(const id of ids) {
      assert(!prior.has(id),'Duplicate historical case '+name+'/'+id)
      prior.set(id,kind)
    }
    const records=groups[name].filter(r=>prior.has(r.id))
    const data=records.map(({id,sql,operation,remaining,otherConnection,archive})=>
      [id,sql,operation,remaining,otherConnection,archive]).sort(([a],[b])=>compare(a,b))
    assert.equal(hash(JSON.stringify(data)),suite.observationSHA,'Runtime observations changed for '+name)
    for(const r of records) {
      existing++
      const previous=prior.get(r.id),next=r.classification,key=name+'/'+r.id
      if(previous!==next) {
        assert.equal(previous,'review','Lost precision for '+key)
        assert(['write','none','read'].includes(next))
        changed.push(key)
      }
      if(next==='write')precise++
      if(next==='review' && r.operation==='')reviewNonWrites++
    }
  }
  assert.equal(existing,baseline.totals.cases)
  for(const [name,records] of Object.entries(groups))for(const r of records) {
    const key='database/'+name+'/'+r.id
    assert(!Object.hasOwn(expected,key),'Duplicate DB case '+key)
    // Ignore no fields that carry an execution site. Some earlier oracles
    // report rule names only. Their write positions are still in sites.
    expected[key]={classification:r.classification,sites:r.sites,gate:r.gate}
    runtime[key]=observedRuntime(r)
  }
  const measured=summarize(Object.keys(expected).map(id=>({id,observed:expected[id],runtime:runtime[id]})))
  assert.deepEqual(measured.totals,totals,'Database totals do not match the execution records')
  for(const [name,values] of measured.groups)for(const [key,value] of Object.entries(values))
    assert.equal(suites[name][key],value,'Incorrect '+key+' in '+name)
  return {expected,runtime,cohort:{release:baseline.release,source:baseline.source,cases:existing,
    writes:baseline.totals.writes,before:baseline.totals.preciseWrites,after:precise,
    reviewNonWrites,improvements:changed.sort(compare),added:totals.cases-existing}}
}
