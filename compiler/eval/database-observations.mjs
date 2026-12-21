// Historical results are an independent, frozen cohort. An improved ratio on
// new samples cannot conceal lost precision or a changed SQL operation on it.
import assert from 'node:assert/strict'
import { compare,hash } from '../snapshot.mjs'

export function databaseCases(baseline,groups,totals) {
  const expected={},changed=[]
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
  }
  assert.equal(Object.keys(expected).length,totals.cases)
  return {expected,cohort:{release:baseline.release,source:baseline.source,cases:existing,
    writes:baseline.totals.writes,before:baseline.totals.preciseWrites,after:precise,
    reviewNonWrites,improvements:changed.sort(compare),added:totals.cases-existing}}
}
