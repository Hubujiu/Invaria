import assert from 'node:assert/strict'
import test from 'node:test'
import { saleorReference, scoreReferences, scoreSaleor } from './saleor-reference.mjs'

const a = 'src/models.py#Order', b = 'src/models.py#Line', c = 'src/models.py#Credit'
const row = (id,effect,...writeTargets)=>({id,effect,writeTargets})

test('the frozen Saleor cohort includes every original location and its review basis',()=>{
  const {sites} = saleorReference
  assert.equal(sites.length,223)
  assert.equal(new Set(sites.map(s=>s.site.file)).size,84)
  for (const s of sites) {
    assert(s.enclosing.startsWith(s.site.file+'#'))
    assert(s.expression && s.reason && s.evidence.length)
    assert(Object.isFrozen(s.writeTargets))
    assert(s.site.line>=1 && s.site.column>=1 && s.site.end>=s.site.line)
  }
  const {reference,decisions,targets,errors} = scoreSaleor(sites.toReversed())
  assert.equal(decisions.tp,reference.write)
  assert.equal(decisions.tn,reference.nonWrite)
  assert.equal(targets.tp,sites.reduce((sum,s)=>sum+s.writeTargets.length,0))
  assert.equal(errors.length,reference.unknown)
  const empty = scoreSaleor([])
  assert.equal(empty.total,223)
  assert.equal(empty.decisions.abstained,reference.write+reference.nonWrite)
  assert.equal(empty.decisions.coverage,0)
  assert.equal(empty.decisions.precision,null)
  assert.equal(empty.decisions.recall,null)
  assert.equal(empty.decisions.overallRecall,0)
  assert.equal(empty.decisions.fn,0)
  assert.equal(empty.targets.abstained,targets.tp)
})

test('decisions and exact model pairs have separate errors and coverage',()=>{
  const truth = [row('multi','write',a,b),row('miss','write',a),row('unlocated','write',a),
    row('extra','query'),row('lock','lock'),row('unknown','unknown'),row('conditional','conditional-write',c),
    row('reader','read')]
  const predictions = [row('multi','write',a,c),row('miss','query'),row('unlocated','write'),
    row('extra','write',b),row('lock','unknown'),row('unknown','write',c),row('conditional','write',c),
    row('reader','query')]
  const {reference,decisions,targets,errors,byEffect} = scoreReferences(truth,predictions)
  assert.deepEqual(reference,{write:4,nonWrite:3,unknown:1})
  assert.deepEqual(decisions,{tp:3,fp:1,tn:1,fn:1,abstained:1,abstainedWrites:0,abstainedNonWrites:1,
    coverage:6/7,precision:3/4,recall:3/4,overallRecall:3/4})
  assert.deepEqual(targets,{tp:2,fp:2,fn:2,abstained:1,exact:1,wrong:1,incomplete:1,unverified:0,
    precision:1/2,recall:1/2,overallRecall:2/5})
  assert.deepEqual(errors.find(e=>e.id==='multi'),{id:'multi',decision:'tp',missing:[b],extra:[c]})
  assert.equal(errors.find(e=>e.id==='unknown').reason,'unverified-reference')
  assert.equal(byEffect.lock.unknown,1)
  assert.equal(byEffect.read.query,1)
})

test('an incomplete prediction, an open reference and a missing row remain distinct',()=>{
  const truth = [row('partial','write',a,b),{...row('open','write',a),targetsComplete:false},row('lost','write',b)]
  const predictions = [{...row('partial','write',a),targetsComplete:false},row('open','write',a,c)]
  const {decisions,targets,errors} = scoreReferences(truth,predictions)
  assert.equal(decisions.fn,0)
  assert.equal(decisions.abstainedWrites,1)
  assert.equal(decisions.recall,1)
  assert.equal(decisions.overallRecall,2/3)
  assert.equal(targets.exact,0)
  assert.equal(targets.incomplete,2)
  assert.equal(targets.abstained,2)
  assert.equal(targets.unverified,1)
  assert.equal(targets.fp+targets.fn,0)
  assert.deepEqual(errors[0].unreported,[b])
  assert.deepEqual(errors[1].unverified,[c])
  assert.equal(errors[2].reason,'missing-prediction')
})

test('malformed proposals cannot change the sample or inflate match counts',()=>{
  const truth = [row('site','write',a)]
  for (const predictions of [
    [row('other','write',a)], [...truth,...truth], [row('site','invalid')], [row('site','write',a,a)],
    [row('site','query',a)], [row('site','write','')], [{...row('site','write'),targetsComplete:true}]
  ]) assert.throws(()=>scoreReferences(truth,predictions))
})
