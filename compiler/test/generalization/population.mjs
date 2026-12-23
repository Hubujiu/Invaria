// These inputs have no annotations. Keep the compiler and source enumeration
// independent of the scoring pass, including when rerunning archived engines.
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {digest} from '../../core/util.mjs'
import {frames,here} from './predict.mjs'
import {manifestReader} from './sources.mjs'

export function population(data=here,resourcesOnly=false) {
  return frames(resourcesOnly).flatMap(([group,stem])=>{
    const read = manifestReader(stem.endsWith('/') ? join(data,stem) : data)
    const load = name=>read((stem.endsWith('/')?'':stem)+name+'.json')
    const projects = load('projects'), census = load('sites')
    assert.equal(projects.length,census.length)
    return projects.map((project,index)=>{
      const {repo,rev,lang,cohort} = project
      const {sites,...identity} = census[index]
      assert.deepEqual(identity,{repo,rev,lang,cohort},repo)
      return {group,index,project,sites,identity:{group,...identity,inputs:digest([project,sites])}}
    })
  })
}

export function checkBatch(batch,identity,sites) {
  const {rows,errors,...input} = batch
  assert.deepEqual(input,identity,'Different project, revision or input digest for '+identity.repo)
  assert(Array.isArray(errors) && Array.isArray(rows),identity.repo)
  assert.equal(rows.length,sites.length,identity.repo)
  const positive = n=>Number.isSafeInteger(n) && n>0
  const located = p=>Array.isArray(p) && typeof p[0]==='string' && p[0].length>0 && positive(p[1]) && positive(p[2])
  const address = p=>located(p) && p.length===4 && typeof p[3]==='string' && p[3].length>0
  // reach() runs on an unapproved projection. A possible witness can end
  // in a static operation if an earlier call introduced the hypothesis.
  function checkEffects(result,where,bySite=false) {
    const {complete,frontiers,truncated} = result
    assert(typeof complete==='boolean' && Number.isSafeInteger(frontiers) && frontiers>=0,where)
    assert(truncated===undefined || typeof truncated==='boolean',where)
    if (complete) assert(frontiers===0 && !truncated,where+' incomplete search')
    const views = ['confirmed','possible']
    if ('deferred' in result) {
      assert.equal(identity.group,'resources')
      assert.equal(typeof result.deferredTruncated,'boolean')
      assert(Number.isSafeInteger(result.unmatchedReturns) && result.unmatchedReturns>=0,where)
      if (result.deferredTruncated || result.unmatchedReturns) assert(frontiers>0,where)
      views.push('deferred')
    }
    for (const view of views) {
      const hits = result[view], label = where+' '+view
      assert(Array.isArray(hits),label)
      if (view!=='confirmed' && hits.length) assert(frontiers>0,label+' without a frontier')
      const seen = new Set()
      for (const hit of hits) {
        assert(hit && ['read','write'].includes(hit.kind) && address(hit.target),label+' invalid effect')
        const key = JSON.stringify([hit.kind,hit.target,...(bySite ?
          [hit.path?.at(-1)?.slice(0,3),hit.end,hit.argument,hit.uncertaintyId] : [])])
        assert(!seen.has(key),label+' duplicate effect '+key)
        seen.add(key)
        assert(Array.isArray(hit.path) && hit.path.length,label+' missing witness')
        if (view==='deferred') assert(['sync','async','await','enter','async-enter'].includes(hit.consumption),label+' invalid consumption')
        else assert(!('consumption' in hit),label+' mislabeled conditional effect')
        let possible = false, consumed = false
        for (const [j,step] of hit.path.entries()) {
          assert(located(step) && step.length===5,label+' invalid position')
          if (step[3]==='consume') {
            assert(view==='deferred' && !consumed && j<hit.path.length-1 && step[4]==='conditional',label+' invalid consumption step')
            consumed = true
            continue
          }
          assert.equal(step[3],j===hit.path.length-1 ? hit.kind : 'call',label+' wrong operation')
          assert(['static','candidate'].includes(step[4]),label+' invalid provenance')
          if (step[4]==='candidate') possible = true
        }
        assert.equal(consumed,view==='deferred',label+' wrong consumption bucket')
        if (!consumed) assert.equal(possible,view==='possible',label+' wrong witness bucket')
        if (bySite) {
          if (hit.argument) assert(Array.isArray(hit.argument) && hit.argument.length===2 && hit.argument.every(positive),label)
          if (hit.end!==undefined) assert(positive(hit.end) && hit.end>=hit.path.at(-1)[1],label)
          if (hit.uncertaintyId) assert(/^unc_[0-9a-f]{16}$/.test(hit.uncertaintyId),label)
        }
      }
    }
    if (!bySite && 'operations' in result) {
      assert.equal(identity.group,'resources')
      assert.deepEqual(Object.keys(result.operations).sort(),[...views].sort(),where+' operation groups')
      checkEffects({...result,...result.operations},where+' operations',true)
      const keys = hits=>new Set(hits.map(h=>JSON.stringify([h.kind,h.target])))
      const pathKey = h=>JSON.stringify([h.kind,h.target,h.path,h.consumption])
      for (const view of views) {
        assert.deepEqual(keys(result.operations[view]),keys(result[view]),where+' changed resources in '+view)
        const witnesses = new Set(result.operations[view].map(pathKey))
        for (const hit of result[view]) assert(witnesses.has(pathKey(hit)),where+' missing original witness in '+view)
      }
    }
  }
  for (const [i,row] of rows.entries()) {
    const where = identity.repo+' '+i
    assert.equal(row?.site,i,where)
    if (identity.group==='resources') {
      if ('unmatched' in row) {
        assert(Number.isSafeInteger(row.unmatched) && row.unmatched>=0 && row.unmatched!==1,where)
        for (const key of ['declaration','confirmed','possible','deferred','operations','unmatchedReturns','deferredTruncated','complete','frontiers','truncated']) {
          assert(!(key in row),where+' unmatched entry with '+key)
        }
      } else {
        assert(address(row.declaration),where+' invalid declaration')
        assert.deepEqual(row.declaration.slice(0,3),[sites[i].file,sites[i].line,sites[i].column],where)
        checkEffects(row,where)
      }
      continue
    }
    const fields = ['calls','candidates','writes','issues']
    if (identity.group==='routes') fields.push('inputs','referencesInside','effects')
    if (identity.group==='delegates') fields.push('passed')
    for (const key of fields) assert(Array.isArray(row[key]),where+' '+key)
    if (identity.group==='routes') {
      assert(!('entries' in row),where+' unverified effective entries')
      for (const key of ['calls','candidates','writes','inputs','referencesInside']) {
        assert(row[key].every(address),where+' invalid '+key)
      }
      // Both lists are produced from the same ordered handler IDs.
      assert.deepEqual(row.effects.map(e=>e?.input),row.inputs,where+' handler mismatch')
      const handlers = new Set(row.inputs.map(a=>JSON.stringify(a)))
      assert.equal(handlers.size,row.inputs.length,where+' duplicate handler')
      assert.equal(row.invoked,row.calls.some(a=>handlers.has(JSON.stringify(a))),where+' invocation mismatch')
      for (const effect of row.effects) checkEffects(effect,where+' '+effect.input[3])
    }
  }
}
