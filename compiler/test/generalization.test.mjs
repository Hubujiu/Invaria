import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {digest} from '../core/util.mjs'
import {binding} from './generalization/storage-score.mjs'
import {counts,outcome} from './generalization/outcomes.mjs'
import {evidence,frozen,read,score} from './generalization/score.mjs'

test('frozen predictions, two independent annotation passes and the review receipts use the original denominators',()=>{
  const {base,first} = frozen()
  assert.equal(base.references,first.references)
  const {byGroup:g,review,byCohort} = first.summary
  assert.equal(first.projects.length,19)
  assert.deepEqual(Object.values(g).map(v=>v.sites),[266,23,59,53])
  assert.equal(byCohort.calibration.sites,144)
  assert.equal(byCohort.holdout.sites,122)
  const event = g.events.metrics
  assert.deepEqual([event.local.yes,event.local.confirmed,event.local.candidate,event.local.missed],[69,17,40,12])
  assert.deepEqual([event.writeTarget.yes,event.writeTarget.no,event.writeTarget.disputed,event.writeTarget.unknown],
    [89,396,19,44])
  assert.equal(event.writeTarget.extra,3)
  const routes = g.routes.metrics
  assert.deepEqual([routes.handler.confirmed,routes.wrappedEntry.missed,routes.registrationAsExecution.falsePositive],[23,3,0])
  const paths = g.delegates.metrics
  assert.deepEqual([paths.parameterPath.yes,paths.parameterPath.candidate,paths.parameterPath.no,paths.parameterPath.extra],[49,48,10,0])
  assert.deepEqual([paths.parameterTarget.total,paths.parameterTarget.no,paths.assumedInvocation.total],[55,6,20])
  const {read,write} = g.resources.metrics
  assert.deepEqual([read.yes,read.no,read.unknown,write.yes,write.no,write.unknown,write.initial],[34,27,5,26,32,5,3])
  assert.deepEqual([review.contexts,review.matching,review.bothUnknown,review.completeDrafts,review.admitted],[33,27,6,0,0])
  assert.equal(paths['reviewTarget.draft'].candidate,48)
  assert.equal(paths['reviewTarget.draft'].extra,0)
})

test('a stale descriptor, wrong input, dropped negative or mismatched issue cannot earn credit',()=>{
  const original = read(join(evidence,'first/predictions.json')), meta = read(join(evidence,'first/metadata.json'))
  for (const mutate of [
    d=>d.projects.pop(),
    d=>d.projects[0].inputs='0'.repeat(64),
    d=>d.projects.find(p=>p.group==='delegates').rows.pop(),
    d=>d.projects[0].rows[0].site=1,
    d=>d.projects[0].rows[0].issues.push('unknown')
  ]) {
    const copy = structuredClone(original)
    mutate(copy)
    assert.throws(()=>score(copy,meta),/different prediction batch|Expected values to be strictly equal/)
    assert.throws(()=>score(copy,{...meta,predictions:digest(copy)}),assert.AssertionError)
  }
  const analysis = read(join(evidence,'first/analysis.json'))
  analysis.rows[0].id = 'unc_0000000000000000'
  assert.throws(()=>score(original,meta,analysis),assert.AssertionError)
})

test('source coordinates, declaring owner and resource kind are all necessary for a file hit',()=>{
  const slot = {owner:'pkg.Store',member:'private:path',kind:'value'}
  const address = ['api.ts',5,3,'Store.private:path']
  const reference = {file:'api.ts',line:5,owner:'Store',member:'#path'}
  const evaluate = (location,overrides={},duplicate=false)=>{
    const row = {address,slot,location}
    return binding(address,'file',{declarations:[{...reference,...overrides}]},
      {declarations:duplicate?[row,row]:[row]})
  }
  assert.equal(evaluate('file'),'target')
  assert.equal(evaluate(undefined),'carrier')
  assert.equal(evaluate('directory'),'carrier')
  assert.equal(evaluate('file',{},true),'ambiguous')
  for (const change of [{owner:'Remote'},{member:'path'},{line:4},{file:'other.ts'}]) {
    assert.equal(evaluate('file',change),'outside')
  }
})

test('an unknown, an initial allocation and a disputed example cannot serve as confirmed negatives',()=>{
  const sample = [
    outcome('op',0,'initial',true,false),outcome('op',1,'unknown',false,true),
    outcome('op',2,'disputed',true,false),outcome('op',3,'no',false,true),
    outcome('op',4,'no',true,false),outcome('op',5,'yes',false,false),
    outcome('op',6,'yes',false,false,{complete:true}),outcome('op',7,'yes',true,true)
  ]
  assert.deepEqual(counts(sample).op,{total:8,yes:3,confirmed:1,candidate:0,missed:2,falseNegative:1,
    no:2,falsePositive:1,extra:1,unknown:1,disputed:1,initial:1,unscoredPredictions:3})
})
