import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { digest, hash } from '../core/util.mjs'
import { businessContext, managedProposal } from '../core/business.mjs'
import { saleorReference, scoreReferences, scoreSaleor } from './saleor-reference.mjs'
import { matchSites, predictions, replay, summarize, verifyReplay } from './validate-saleor-ai.mjs'

test('the offline Saleor report can be rescored from recorded static decisions and both independent votes',()=>{
  const read = name=>fs.readFileSync(new URL(name,import.meta.url),'utf8')
  const report = JSON.parse(read('../../docs/gate/evidence/saleor-ai.json'))
  const text = read('../../docs/gate/evidence/saleor-bindings.json')
  const raw = read('./saleor/ai-answers.json')
  const {baseline,analysis,counterfactual} = report
  assert.equal(report.sitesSha256,saleorReference.sitesSha256)
  assert.equal(report.reviewSha256,saleorReference.reviewSha256)
  assert.equal(analysis.bindingsSha256,hash(text))
  assert.equal(analysis.answersSha256,hash(raw))
  assert.equal(counterfactual.answersSha256,hash(read('./saleor/drift-answers.json')))
  const change = read('./saleor/write-change-answers.json')
  const {addedWrite} = report
  assert.equal(addedWrite.answersSha256,hash(change))
  assert.deepEqual(JSON.parse(change).map(r=>r.id).sort(),[...addedWrite.changed,...addedWrite.controls].sort())
  for (const {id,proposer,reviewer} of JSON.parse(change)) {
    const expected = addedWrite.changed.includes(id) ? 'write' : 'no-write'
    assert.equal(proposer.effect,expected)
    assert.equal(reviewer.effect,expected)
  }
  assert.equal(addedWrite.edgesAfterSimulatedApproval,addedWrite.changed.length)
  assert.equal(addedWrite.restored.stale,addedWrite.changed.length)
  assert.equal(addedWrite.restored.remainingWriteEdges,0)
  assert.deepEqual(baseline.map(r=>r.id),saleorReference.sites.map(r=>r.id))
  const {rules} = businessContext(text)
  const answers = JSON.parse(raw).sites
  assert.deepEqual(answers.map(a=>a.id).sort(),baseline.flatMap(i=>i.issueId ?? []).sort())
  const writes = new Map()
  const items = answers.map(({id,proposer:proposal,reviewer:review})=>{
    const rule = rules.get('ai.'+id)
    if (rule) {
      assert(managedProposal(rule))
      assert.equal(rule.analysis.answersDigest,digest([proposal,review]))
      assert.equal(rule.kind,proposal.effect)
      assert.equal(rule.kind,review.effect)
      assert.deepEqual(rule.targets,[...proposal.targets].sort())
      assert.deepEqual(rule.targets,[...review.targets].sort())
      if (rule.complete) writes.set(id,rule.targets)
    }
    const status = rule ? (rule.complete?'proposed':'partial') :
      proposal.effect==='no-write' && review.effect==='no-write' ? 'no-write' : 'abstained'
    return {id,proposal,review,status,rule}
  })
  assert.equal(rules.size,items.filter(i=>i.rule).length)
  assert.equal(writes.size,report.approval.writeSites)
  const rows = predictions(baseline,items,writes)
  assert.equal(digest(rows),report.predictionsDigest)
  for (const [key,values] of Object.entries(rows))
    assert.deepEqual(summarize(values,scoreSaleor),report.scores[key],key)
  verifyReplay(report.scores)
  assert.deepEqual(report.inventory.outsideCohort,[])
  // A static false negative must fail even if the archive is regenerated
  // from that very same set of erroneous predictions.
  const broken = structuredClone(rows.l2)
  const write = broken.findIndex(r=>r.effect==='write')
  broken[write] = {id:broken[write].id,effect:'read'}
  const l2 = summarize(broken,scoreSaleor)
  assert.throws(()=>verifyReplay({...report.scores,l2}),/missed writes/)
  broken[write] = {...rows.l2[write],writeTargets:['unrelated/model.py#Different']}
  assert.throws(()=>verifyReplay({...report.scores,l2:summarize(broken,scoreSaleor)}),/incorrect write targets/)
})

test('Saleor remaps a reused uncertainty ID by exact call position and expression',()=>{
  const source = {method:'run',expression:'rows.run()',enclosing:'src/a.py#f'}
  const at = (id,line)=>({...source,id,site:{file:'src/a.py',line,column:5,end:line}})
  const a = at('a',1), b = at('b',2)
  const decisions = [{...a,kind:'read'},{...b,kind:'uncertain',target:'T'}]
  const issues = [{...b,id:a.id,status:'pending',subject:{targetSymbol:'T'}}]
  const rows = matchSites([a,b],decisions,issues)
  assert.deepEqual(rows,[{id:'a',effect:'read'},{id:'b',effect:'unknown',issueId:'a'}])
  const output = predictions(rows,[{id:'a'}],new Map([['a',['T']]]))
  assert.deepEqual(output.accepted,[{id:'a',effect:'read'},{id:'b',effect:'write',writeTargets:['T']}])
  for (const patch of [{method:'other'},{enclosing:'src/a.py#g'},{expression:'other.run()'},
    {site:{...b.site,column:6}},{site:{...b.site,end:3}}])
    assert.throws(()=>matchSites([{...b,...patch}],decisions,issues),/Missing or ambiguous/)
  assert.throws(()=>matchSites([b],[...decisions,decisions[1]],issues),/ambiguous/)
})

test('both replayed answers require their original context even when provider errors are isolated',async()=>{
  const context = {issue:{id:'x'},truncated:false}
  const row = {id:'x',contextDigest:digest(context),proposer:{effect:'no-write'},reviewer:{effect:'unknown'}}
  assert.throws(()=>replay([row],['z']))
  assert.throws(()=>replay([row,row],['x']))
  const {analysts,verify} = replay([row],['x'])
  assert.deepEqual(await analysts.proposer.analyze(context),row.proposer)
  await assert.rejects(analysts.reviewer.analyze({...context,truncated:true}),/Changed AI context/)
  assert.throws(verify,/Missing or changed/)
  assert.deepEqual(await analysts.reviewer.analyze(context),row.reviewer)
  verify()
})

test('Saleor scoring separates false alarms, false withdrawals, partial targets and pending writes',()=>{
  const truth = [
    {id:'withdrawn',effect:'conditional-write',writeTargets:['X']},
    {id:'partial',effect:'write',writeTargets:['A','B']},
    {id:'disputed',effect:'query',writeTargets:[]}
  ]
  const baseline = truth.map(({id})=>({id,issueId:id,effect:'unknown'}))
  const yes = {effect:'write',targets:['A'],complete:false}, no = {effect:'no-write'}
  const rows = predictions(baseline,[
    {id:'withdrawn',status:'no-write',proposal:no,review:no},
    {id:'partial',status:'partial',proposal:yes,review:yes,rule:{kind:'write',targets:['A'],complete:false}},
    {id:'disputed',status:'disputed',proposal:yes,review:no}
  ],new Map())
  const score = name=>summarize(rows[name],s=>scoreReferences(truth,s))
  assert.deepEqual(score('proposer').falsePositives,['disputed'])
  assert.deepEqual(score('reviewer').falsePositives,[])
  assert.deepEqual(score('consensusTriage').falseNegatives,['withdrawn'])
  assert.equal(score('consensusTriage').negativeDecisions,1)
  const candidates = score('writeCandidates')
  assert.equal(candidates.decisions.tp,1)
  assert.deepEqual(candidates.abstainedWrites,['withdrawn'])
  assert.equal(candidates.targets.incomplete,1)
  assert.equal(candidates.targets.abstained,2)
  assert.equal(candidates.targets.fn,0)
  assert.deepEqual(score('accepted'),score('l2'))
  assert.equal(score('accepted').decisions.abstained,3)
})
