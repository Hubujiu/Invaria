import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { businessContext, managedProposal } from '../core/business.mjs'
import { digest, hash, stable, strictJSON } from '../core/util.mjs'
import { answersSha256, inheritedSample, inheritedVotes, scoreInherited, sitesSha256 } from './saleor-indirect.mjs'
import { saleorReference, scoreSaleorResources } from './saleor-reference.mjs'
import { frozenSaleorVotes, promptVotes, validateSaleorAI, verifyReplay } from './validate-saleor-ai.mjs'
import { currentStockAnswers, stockAnswers } from './validate-saleor-stock.mjs'
import { forecast, predictions, recordedItems, summarize } from './write-evaluation.mjs'

const evidence = file=>fs.readFileSync(new URL('../../docs/gate/evidence/saleor-'+file+'.json',import.meta.url),'utf8')
const report = strictJSON(evidence('resources'))
const prior = strictJSON(evidence('ai'))
const storage = 'saleor/core/__init__.py#private_storage', model = 'saleor/core/models.py#EventPayload'

function verifyRound(round,{answers,answersSha256},text) {
  const {baseline,approval,analysis,scores} = round
  const {rules} = businessContext(text)
  assert.equal(round.sitesSha256,saleorReference.sitesSha256)
  assert.equal(round.reviewSha256,saleorReference.reviewSha256)
  assert.deepEqual(baseline,prior.baseline)
  assert.equal(round.siteResourcePairs,29)
  assert.equal(analysis.verifiedContexts,23)
  assert.equal(analysis.bindingsSha256,hash(text))
  assert.deepEqual(analysis.answersSha256,answersSha256)
  assert.deepEqual(answers.map(a=>a.id),baseline.flatMap(s=>s.issueId ?? []))
  assert.equal(analysis.votesDigest,digest(answers.map(a=>[a.id,a.proposer,a.reviewer])))
  const writes = new Map(), partial = []
  const items = answers.map(({id,proposer:proposal,reviewer:review})=>{
    const rule = rules.get('ai.'+id)
    if (!rule) {
      assert.equal(proposal.effect,'no-write')
      assert.equal(review.effect,'no-write')
      return {id,proposal,review,status:'no-write'}
    }
    assert(managedProposal(rule))
    assert.equal(rule.analysis.answersDigest,digest([proposal,review]))
    assert.equal(rule.kind,'write')
    for (const a of [proposal,review]) {
      assert.equal(a.effect,rule.kind)
      assert.deepEqual([...a.targets].sort(),rule.targets)
      assert.equal(a.complete,rule.complete)
    }
    if (rule.complete) writes.set(id,rule.targets)
    else {
      partial.push(id)
      assert.deepEqual(rule.targets,[storage,model])
      assert(rule.evidence.includes('saleor/settings.py'))
      assert(rule.evidence.includes(storage))
    }
    return {id,proposal,review,status:rule.complete?'proposed':'partial',rule}
  })
  assert.deepEqual([rules.size,writes.size,partial.length],[6,1,5])
  assert.deepEqual([...writes.keys()],[report.counterfactual.id])
  assert.deepEqual(analysis.results,{proposed:1,partial:5,'no-write':17})
  assert.equal(approval.simulated,true)
  assert.deepEqual([approval.checkedInProjection,approval.humanRequired,approval.resolved,approval.partial,
    approval.writeSites,approval.staticTruth,approval.factsShaUnchanged],[23,1,1,5,1,'unknown',true])
  const rows = predictions(baseline,items,writes)
  assert.equal(digest(rows),round.predictionsDigest)
  for (const [name,values] of Object.entries(rows)) assert.deepEqual(summarize(values,scoreSaleorResources),scores[name])
  verifyReplay(scores,true)
  return {rows,partial}
}

test('Saleor verifies the independent model and external labels at the same 223 positions',()=>{
  const {rows,partial} = verifyRound(report,frozenSaleorVotes(),evidence('resource-bindings'))
  const {storageDrift,scores} = report
  assert.deepEqual(storageDrift.ids,partial.sort())
  const {fields,stores,sites} = report.inventory.storage
  assert.deepEqual(fields,[{model,name:'payload_file',storage}])
  assert.deepEqual([...sites].sort(),partial)
  assert.deepEqual(stores.map(s=>[s.id,s.storage,s.storageInputsIncomplete]),[[storage,'django-file',true]])
  const [{storageConfig:config,storageProviders}] = stores
  assert.equal(config.key,'PRIVATE_FILE_STORAGE')
  assert.equal(config.incomplete,false)
  assert.deepEqual(config.defaults.map(d=>d.module),['saleor.settings','saleor.settings'])
  assert.deepEqual(config.assignments.map(d=>d.line),[593,595,597,599])
  assert.deepEqual(storageProviders.map(p=>p.bases[0]),['django.utils.functional.LazyObject',
    'storages.backends.s3boto3.S3Boto3Storage','storages.backends.gcloud.GoogleCloudStorage','storages.backends.azure_storage.AzureStorage'])
  assert.equal(storageDrift.forcedProviderFailure,true)
  assert.equal(storageDrift.stale,5)
  assert.deepEqual(storageDrift.reanalysis,{failed:5})
  assert.deepEqual(storageDrift.afterRestore,{stale:5,writeEdges:0})
  // Even a positive vote fails the resource regression if it forgets the
  // external write or claims full coverage with only the model as evidence.
  for (const targetsComplete of [false,true]) {
    const broken = structuredClone(rows.consensusTriage)
    const row = broken.find(r=>r.writeTargets?.includes(storage))
    Object.assign(row,{targetsComplete,writeTargets:[model]})
    const consensusTriage = summarize(broken,scoreSaleorResources)
    assert.throws(()=>verifyReplay({...scores,consensusTriage},true),/incorrect write targets/)
  }
})

test('The current instructions have a new pair of answers at every original pending site',async()=>{
  const repeated = strictJSON(evidence('prompt')), fresh = promptVotes()
  const initial = frozenSaleorVotes().answers
  assert.equal(repeated.analysis.protocolDigest,fresh.protocolDigest)
  assert.equal(repeated.factsSha,report.factsSha)
  assert.deepEqual(repeated.inventory,report.inventory)
  for (const name of ['inherited','counterfactual','addedWrite','storageDrift']) assert(!(name in repeated))
  for (const [i,row] of fresh.answers.entries()) {
    assert.equal(row.id,initial[i].id)
    assert.equal(row.contextDigest,initial[i].contextDigest)
    for (const role of ['proposer','reviewer']) assert.notDeepEqual(row[role],initial[i][role])
  }
  verifyRound(repeated,fresh,evidence('prompt-bindings'))
  assert.deepEqual(repeated.analysis.originalIdsByStatus,report.analysis.originalIdsByStatus)
  assert.deepEqual(repeated.scores,report.scores)
  await assert.rejects(validateSaleorAI(null,true,undefined,true),/--prompt-replay/)
})

test('Saleor reanalysis withdraws deleted writes and waits for approval before adding new ones',()=>{
  const {counterfactual:removed,addedWrite:added} = report
  // The evidence now expires through the business binding. The caller,
  // reviewed context and resulting withdrawal must match the first run.
  assert.deepEqual(removed,{...prior.counterfactual,reason:'business-evidence-changed'})
  assert.deepEqual(removed.results,{'no-write':1})
  assert.deepEqual([removed.reanalyzed,removed.prior,removed.status,removed.remainingWriteEdges,
    removed.configurationUpdated],[1,'resolved','stale',0,false])
  assert.deepEqual(added,prior.addedWrite)
  assert.deepEqual([added.changed.length,added.controls.length,added.reanalyzed,added.repeatedWhenUnchanged],[6,4,10,0])
  assert.deepEqual(added.results,{proposed:6,'no-write':4})
  assert.deepEqual([added.requiredHuman,added.edgesBeforeApproval,added.edgesAfterSimulatedApproval],[6,0,6])
  assert.deepEqual(added.restored,{results:{'no-write':10},stale:6,remainingWriteEdges:0})
})

test('Additional inherited calls have their own frozen positions and dry-run judgments',()=>{
  const {inherited:r,inventory} = report
  assert.equal(r.sitesSha256,sitesSha256)
  assert.equal(r.answersSha256,answersSha256)
  assert.equal(inventory.crossBoundaryMayWrite,51)
  const positions = inventory.outsideCohort.map(p=>stable([p.id,p.site])).sort()
  assert.deepEqual(positions,inheritedSample.sites.map(p=>stable([p.id,p.site])).sort())
  assert.deepEqual(r.baseline.map(p=>p.issueId),r.baseline.map(p=>p.id))
  const predictions = forecast(r.baseline,recordedItems(inheritedVotes(),r.statusById))
  const result = {baseline:r.baseline,sitesSha256,answersSha256,verifiedContexts:28,...predictions}
  assert.deepEqual(scoreInherited(result),r)
  result.outputs.consensusTriage[0].effect = 'unknown'
  assert.throws(()=>scoreInherited(result))
})

function verifyStock(after,original,votes) {
  const before = strictJSON(evidence('stock-drift'))
  const key = r=>stable([r.site,r.from,r.before,r.method,r.expression])
  assert.equal(after.saleor,before.saleor)
  assert.equal(after.originalFactsSha,original.factsSha)
  assert.notEqual(after.editedFactsSha,after.originalFactsSha)
  assert(after.incrementalMatchesFull && after.restored)
  assert.equal(after.files,1145)
  assert.deepEqual(after.rows.map(key).sort(),before.rows.map(key).sort())
  const now = new Map(after.rows.map(r=>[key(r),r]))
  assert.equal(now.size,33)
  assert.equal(new Set(after.rows.map(r=>r.id)).size,33)
  assert(after.rows.every(r=>r.after==='uncertain' && r.effect==='may-write' &&
    r.action===(r.scope==='CROSS_BOUNDARY'?'review':'warn')))
  assert.equal(after.rows.filter(r=>r.action==='review').length,17)
  const lost = before.rows.filter(r=>r.after==='missing').map(r=>now.get(key(r)))
  assert.deepEqual(lost.map(r=>r.method).sort(),['__bool__',...Array(5).fill('__iter__'),'list'])
  assert(lost.every(r=>r.before==='read' && r.reason==='unverified-queryset-return'))
  const {answers,answersSha256} = votes, review = after.evaluationReview
  assert.deepEqual([...review.ids].sort(),lost.map(r=>r.id).sort())
  assert.deepEqual(answers.map(a=>a.id).sort(),[...review.ids].sort())
  assert(answers.every(a=>[a.proposer,a.reviewer].every(v=>v.effect==='unknown' && !v.complete && !v.targets.length)))
  assert.deepEqual(review,{ids:review.ids,answersSha256,verifiedContexts:7,dryRun:true,results:{abstained:7},
    votesDigest:digest(answers.map(a=>[a.id,a.proposer,a.reviewer]))})
}

test('Every old stock access has a distinct, pending site after the manager changes',()=>{
  verifyStock(strictJSON(evidence('stock-reviewed')),report,stockAnswers())
})

test('current operation evidence keeps both frozen denominators and also expires the dependent opinion',()=>{
  const load = name=>fs.readFileSync(new URL('../../docs/gate/evidence/current/saleor-'+name+'.json',import.meta.url),'utf8')
  const current = strictJSON(load('resources')), repeated = strictJSON(load('prompt'))
  const {partial}=verifyRound(current,frozenSaleorVotes(),load('resource-bindings'))
  verifyRound(repeated,promptVotes(),load('prompt-bindings'))
  assert.equal(current.factsSha,repeated.factsSha)
  assert.equal(current.pluginsSha,repeated.pluginsSha)
  assert.equal(repeated.analysis.protocolDigest,promptVotes().protocolDigest)
  assert.deepEqual(current.inventory,repeated.inventory)
  for (const run of [current,repeated]) assert.deepEqual(run.scores,report.scores)
  for (const field of ['counterfactual','addedWrite','inherited']) assert.deepEqual(current[field],report[field])
  const {storageDrift:change}=current
  assert.deepEqual(change.ids,partial.sort())
  assert.equal(change.stale,5)
  assert.deepEqual(change.reanalysis,{failed:6})
  const previous=frozenSaleorVotes().answers.find(a=>a.id===change.pendingOpinion.id)
  assert.equal(previous.proposer.effect,'no-write')
  assert.deepEqual(change.pendingOpinion,{id:previous.id,unchangedInput:previous.contextDigest,status:'pending'})
  assert.deepEqual(change.afterRestore,{stale:5,writeEdges:0})
  const votes=currentStockAnswers(), original=stockAnswers().answers
  assert.equal(votes.answers.filter((a,i)=>a.contextDigest!==original[i].contextDigest).length,1)
  verifyStock(strictJSON(load('stock-reviewed')),current,votes)
})
