import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { bus } from '../commands/index.mjs'
import { analysisProtocol } from '../ai/analysts.mjs'
import { bindingsFile, gitFiles } from '../core/snapshot.mjs'
import { digest, group, hash, json, siteOf, stable, strictJSON } from '../core/util.mjs'
import { decisionsFor, predictions, replay, summarize, updateVotes } from './write-evaluation.mjs'
import { checkInherited, inheritedSample, scoreInherited, trial } from './saleor-indirect.mjs'
export { decisionsFor, predictions, replay, summarize } from './write-evaluation.mjs'
import { fixture } from './helpers.mjs'

const data = name => fs.readFileSync(new URL('./saleor/'+name+'.json',import.meta.url))
const positions = data('may-write-sites')
const sample = JSON.parse(positions)
const {saleor,sites,scope,effect,sourceSha256} = sample
const counts = (rows,key) => Object.fromEntries([...group(rows,key)].map(([k,v])=>[k,v.length]))
const byId = rows => new Map(rows.map(row=>[row.id,row]))

export function sources(checkout) {
  assert(checkout,'Pass --saleor PATH to a local Git repository containing '+saleor)
  const names = execFileSync('git',['--no-replace-objects','-C',checkout,'ls-tree','-r','--name-only','-z',saleor,'--','saleor'],
    {encoding:'utf8',env:{...process.env,GIT_NO_LAZY_FETCH:'1'}})
    .split('\0').filter(file=>file.endsWith('.py') && !/\/(tests?|migrations)\//.test(file))
  const {entries} = gitFiles(checkout,saleor,names,file=>file.endsWith('.py'))
  const bytes = entries.reduce((n,[,body])=>n+body.length,0)
  assert.equal(entries.length,1145)
  assert.equal(bytes,7281277)
  return {files:Object.fromEntries(entries.map(([file,body])=>[file,body.toString()])),bytes}
}

// Match expressions to the frozen *positions*. Inserting or consuming another
// issue in the same scope can change an ID, or reuse an old one elsewhere.
const position = row => stable([row.site,row.enclosing,row.expression ?? row.reason?.expression])
const identity = row => stable([row.site,row.enclosing,row.expression,row.method])
const operation = row => stable([siteOf(row.memberSite ?? row),row.enclosing ?? row.from,
  row.kind,row.method,row.target ?? row.binding])

export function matchSites(input,decisions,issues) {
  const byCall = group(decisions,identity), pending = group(issues,position)
  return input.map(site=>{
    const matches = byCall.get(identity(site))
    assert.equal(matches?.length,1,'Missing or ambiguous Django call '+site.id)
    const [d] = matches, {id} = site
    if (d.kind==='write') return {id,effect:'write',writeTargets:[d.target]}
    if (d.kind==='lazy') return {id,effect:d.reason==='row-lock-option'?'lock':'query'}
    if (d.kind==='read') return {id,effect:'read'}
    assert.equal(d.kind,'uncertain',id)
    const unresolved = pending.get(position(d))?.filter(u=>!u.subject.evaluation)
    assert.equal(unresolved?.length,1,'Missing or ambiguous uncertainty '+id)
    const [issue] = unresolved
    assert.equal(issue.subject.targetSymbol,d.target,id)
    assert.equal(issue.status,'pending',id)
    return {id,effect:'unknown',issueId:issue.id}
  })
}

async function inventory(run) {
  const {facts} = await run('facts')
  const {model} = await run('model')
  assert.deepEqual(facts.parseErrors,[])
  const decisions = decisionsFor(facts)
  const accesses = group(facts.accesses.filter(a=>a.provenance==='static'),operation)
  const terminals = decisions.filter(d=>d.kind==='write' || d.kind==='read')
  for (const [key,rows] of group(terminals,operation))
    assert.equal(accesses.get(key)?.length,rows.length,'Unverified static access '+key)
  const issues = model.uncertainties.filter(u=>u.scope===scope && u.subject.effectBound===effect)
  const baseline = matchSites(sites,decisions,issues)
  const ids = baseline.filter(row=>row.issueId).map(row=>row.issueId)
  assert.equal(new Set(ids).size,ids.length)
  const outside = issues.filter(u=>!ids.includes(u.id)).map(({id,site})=>({id,site}))
  const inherited = matchSites(inheritedSample.sites,decisions,issues)
  // Keep the original denominator intact. No new alert disappears into
  // a count: every additional position requires its own frozen review.
  assert.deepEqual(outside.map(r=>r.id).sort(),inherited.flatMap(r=>r.issueId ?? []).sort(),
    'New cross-boundary may-write sites need independent review')
  const hinted = new Set(issues.flatMap(u=>u.relatedResources ?? []))
  const fields = facts.resources.flatMap(r=>(r.fileFields ?? []).filter(f=>hinted.has(f.storage))
    .map(f=>({model:r.id,...f})))
  const stores = facts.resources.filter(r=>hinted.has(r.id))
  assert(!facts.accesses.some(a=>hinted.has(a.binding)),'A storage declaration does not prove any access')
  return {baseline,inherited,inventory:{
    files:facts.files.length,parseErrors:facts.parseErrors.length,accesses:counts(facts.accesses,a=>a.kind),
    django:counts(decisions,d=>d.kind),verifiedAccesses:terminals.length,
    crossBoundaryMayWrite:issues.length,outsideCohort:outside,
    storage:{fields,stores,sites:issues.filter(u=>u.relatedResources?.length).map(u=>u.id)},
    originalSites:sites.length,originalFiles:new Set(sites.map(s=>s.site.file)).size,
    matched:counts(baseline,r=>r.effect),
    remapped:baseline.filter(r=>r.issueId && r.issueId!==r.id).map(({id,issueId})=>({id,issueId}))
  }}
}

export function frozenSaleorVotes() {
  const answersSha256 = {
    'ai-answers':'03102d65ce47918337df064f73d88ddf257f841a28715df5d661ddfebbde9f6a',
    'storage-answers':'d3e950e2031cc2a65945d2969ac8cae69f8d0298075e2002cda4e054f6a881eb'
  }
  const read = name=>{
    const raw = data(name)
    assert.equal(hash(raw),answersSha256[name])
    return strictJSON(raw.toString())
  }
  const original = read('ai-answers').sites
  const configured = read('storage-answers')
  assert.deepEqual([original.length,configured.length],[23,5])
  const answers = updateVotes(original,configured)
  return {answers,answersSha256}
}

// A separate paired trial used the updated instructions at every site.
// Never backfill its missing or changed inputs with older answers.
export function promptVotes() {
  const raw = data('prompt-answers')
  const sha = hash(raw)
  assert.equal(sha,'7992fbe93931cc9d1fe51ebf8f3fc72d99f78d3047a2e22e5a5c99497e35109e')
  const {answers,protocolDigest} = strictJSON(raw.toString())
  assert.equal(protocolDigest,digest(['proposer','reviewer'].map(analysisProtocol)))
  assert.equal(answers.length,23)
  return {answers,answersSha256:{'prompt-answers':sha},protocolDigest}
}

async function generate(root,baseline,live,repeatPrompt) {
  const original = new Map(baseline.filter(r=>r.issueId).map(r=>[r.issueId,r.id]))
  const ids = [...original.keys()]
  const frozen = live ? undefined : repeatPrompt ? promptVotes() : frozenSaleorVotes()
  const playback = live ? undefined : replay(frozen.answers,ids)
  const batch = await bus.dispatch('bindings generate',{ids,limit:512},{root,analysts:playback?.analysts})
  playback?.verify()
  assert.deepEqual(batch.items.map(i=>i.id).sort(),[...ids].sort())
  if (!live) assert(!batch.counts.failed,'Invalid replay vote or evidence')
  const rules = batch.items.flatMap(i=>i.rule ?? [])
  assert.deepEqual(batch.generated,rules.map(r=>r.id))
  assert.equal(batch.written,rules.length>0)
  const file = path.join(root,bindingsFile)
  if (rules.length) assert.deepEqual(JSON.parse(fs.readFileSync(file)),{version:1,bindings:rules})
  else assert(!fs.existsSync(file))
  return {batch,analysis:{
    mode:live?'live':'replay',...(!live && {answersSha256:frozen.answersSha256,verifiedContexts:ids.length}),
    ...(repeatPrompt && {protocolDigest:frozen.protocolDigest}),
    results:batch.counts,generated:rules.length,
    originalIdsByStatus:Object.fromEntries([...group(batch.items,i=>i.status)].map(
      ([status,items])=>[status,items.map(i=>original.get(i.id))])),
    votesDigest:digest(batch.items.map(({id,proposal,review})=>[id,proposal,review]))
  }}
}

async function approve(run,before,batch) {
  // The only simulated human action is approval inside the disposable
  // fixture. Neither generation nor preview may have updated the graph.
  assert.equal(batch.generationId,before.generationId)
  const preview = batch.written && await run('bindings preview')
  const current = await run('status')
  for (const key of ['generationId','factsSha','resolutionsSha','snapshotSha'])
    assert.equal(current[key],before[key])
  const staged = (await run('model')).model
  assert.equal(staged.accesses.length,before.builds[0].accesses)
  assert(staged.uncertainties.every(u=>u.status==='pending'))
  let after = before
  if (preview) {
    const {generationId,reviewDigest,items} = preview
    assert.equal(generationId,before.generationId)
    assert.deepEqual(items.map(i=>i.bindingId).sort(),[...batch.generated].sort())
    assert(items.every(i=>i.before==='pending' && i.analysis))
    assert(items.every(i=>i.kind!=='write' || i.status!=='resolved' || i.humanRequired))
    after = await run('bindings import',{generationId,reviewDigest,actorId:'saleor-benchmark-simulation'})
    assert.equal(after.change.reviewDigest,reviewDigest)
    assert.deepEqual(after.change.imported.sort(),items.map(i=>i.uncertaintyId).sort())
  }
  assert.equal(after.factsSha,before.factsSha)
  const {model} = await run('model')
  const {projection} = await run('projection')
  const relations = group(projection.topology.edges.filter(e=>e.uncertaintyId),e=>e.uncertaintyId)
  const issues = byId(model.uncertainties)
  const accesses = group(model.accesses,a=>a.uncertaintyId)
  const writes = new Map()
  for (const {id,rule} of batch.items) {
    const u = issues.get(id), edges = accesses.get(id) ?? []
    const projected = relations.get(id) ?? []
    assert.equal(u.staticTruth,'unknown')
    assert.equal(u.status,rule ? (rule.complete?'resolved':'partial') : 'pending')
    if (u.status==='partial') assert.deepEqual(u.businessTargets,rule.targets)
    if (u.status!=='resolved') {
      assert.deepEqual(projected.map(e=>[e.kind,e.status]),[['uncertainty',u.status]])
    } else if (rule.kind!=='call') {
      assert.deepEqual(projected.map(e=>e.target).sort(),[...rule.targets].sort())
      assert(projected.every(e=>e.kind===rule.kind && e.provenance==='human' && e.bindingId===rule.id))
    }
    if (u.status!=='resolved' || rule.kind==='call') {
      assert.deepEqual(edges,[])
      continue
    }
    for (const edge of edges) {
      assert.equal(edge.bindingId,rule.id)
      assert.equal(edge.provenance,'human')
      assert.equal(edge.from,u.enclosing)
      assert.deepEqual(siteOf(edge),u.site)
      assert.equal(edge.kind,rule.kind)
    }
    const targets = edges.map(a=>a.binding).sort()
    assert.deepEqual(targets,[...rule.targets].sort())
    if (rule.kind==='write') writes.set(id,targets)
  }
  assert.equal(model.accesses.filter(a=>a.provenance!=='static' && a.kind==='write').length,
    [...writes.values()].flat().length)
  return {writes,approval:{
    simulated:!!preview,generationBefore:before.generationId,generationAfter:after.generationId,
    reviewDigest:preview?.reviewDigest,humanRequired:preview ? preview.items.filter(i=>i.humanRequired).length : 0,
    resolved:after.change?.resolved ?? 0,partial:after.change?.partial ?? 0,
    writeSites:writes.size,checkedInProjection:batch.items.length,factsShaUnchanged:true,verdict:after.verdict,staticTruth:after.builds[0].staticTruth,
    accesses:model.accesses.length,diagnostics:model.diagnostics.length
  }}
}

// Only the pinned replay is a regression gate. Re-recording a consistent
// but less accurate archive may not silently change the expected results.
// Keep these expectations separate from inference and the reference scorer.
export function verifyReplay(scores,resources=false) {
  const triage = [24,199,5]
  for (const [name,[tp,tn,partial]] of Object.entries({
    l2:[18,182,0],proposer:triage,reviewer:triage,consensusTriage:triage,
    writeCandidates:[24,182,5],accepted:[19,182,0]
  })) {
    const {decisions:d,targets:t,falsePositives,falseNegatives,targetErrors} = scores[name]
    assert.deepEqual(falsePositives,[],name+' false positive sites')
    assert.deepEqual(falseNegatives,[],name+' missed writes')
    assert.deepEqual(targetErrors,[],name+' incorrect write targets')
    assert.deepEqual([d.tp,d.tn,d.fp,d.fn,d.abstainedWrites,d.abstainedNonWrites],
      [tp,tn,0,0,24-tp,199-tn],name+' decision coverage')
    const pairs = resources && tp===24 ? 29 : tp
    assert.deepEqual([t.tp,t.fp,t.fn,t.exact,t.incomplete,t.wrong,t.unverified,t.abstained],
      [pairs,0,0,tp-partial,partial,0,0,(resources ? 29 : 24)-pairs],name+' write target coverage')
  }
}

// Counterfactual in the disposable fixture only. Keep the caller and the
// commit flag identical, changing just the implementation of the callee.
// The original answers must not be replayed against this different source.
async function drift(root,put,files,writes) {
  const file = 'saleor/checkout/models.py'
  const save = '        if commit:\n            self.save(update_fields=["country"])'
  assert.equal(files[file].split(save).length,2)
  const raw = data('drift-answers')
  assert.equal(hash(raw),'9b0fe13936ce3e9bf373a4afdfd59422edfef08ec20c96d2cfdcc03c6293ffd3')
  const row = strictJSON(raw.toString()), {id,contextDigest} = row
  assert.equal(writes.get(id)?.length,1)
  const playback = replay([row],[id])
  put({[file]:files[file].replace(save,'        if commit:\n            return')})
  const after = await bus.dispatch('sync',{reanalyze:true},{root,analysts:playback.analysts})
  playback.verify()
  const {reanalysis} = after
  assert.deepEqual(after.stale,[id])
  assert.deepEqual(reanalysis.counts,{'no-write':1})
  assert.equal(reanalysis.written,false)
  const {model} = await bus.dispatch('model',{},{root})
  const issue = model.uncertainties.find(u=>u.id===id)
  assert.equal(issue.status,'stale')
  assert.equal(issue.resolution.previousStatus,'resolved')
  assert(!model.accesses.some(a=>a.uncertaintyId===id))
  const {items:[receipt]} = await bus.dispatch('bindings reviews',{id},{root})
  assert.equal(receipt.inputDigest,contextDigest)
  assert.equal(receipt.analyzedGeneration,after.generationId)
  return {file,id,mutation:'Checkout.set_country: return instead of save when commit is true',
    answersSha256:hash(raw),contextDigest,results:reanalysis.counts,reanalyzed:reanalysis.total,
    generation:after.generationId,status:issue.status,reason:issue.resolution.staleReason,
    prior:issue.resolution.previousStatus,remainingWriteEdges:0,configurationUpdated:reanalysis.written}
}

// Introduce a side effect without changing callers. Four sibling calls see
// the same QuerySet source but do not execute the changed method. They are
// negative controls for attributing a class-wide write to the wrong member.
async function writeChange(root,put,files,baseline) {
  const file = 'saleor/product/managers.py'
  const before = '    def sellable(self):\n        return self.filter(sellable_listing_q())'
  const mutation = '        self.filter(price_amount__isnull=True).update(is_available_for_purchase=False)'
  const after = before.replace('\n','\n'+mutation+'\n')
  assert.equal(files[file].split(before).length,2)
  const originalIds = new Map(baseline.map(r=>[r.id,r.issueId]))
  const idsFor = method=>sites.filter(s=>s.method===method).map(s=>originalIds.get(s.id)).sort()
  const changed = idsFor('sellable')
  const controls = idsFor('annotate_preorder_quantity_allocated')
  const ids = [...changed,...controls]
  const raw = data('write-change-answers')
  assert.equal(hash(raw),'e9fbecd2b9c04d13ad11176325764451572fdddf714bb72d8f82c98af5479495')
  const retry = async rows=>{
    const playback = replay(rows,ids)
    const sync = await bus.dispatch('sync',{reanalyze:true},{root,analysts:playback.analysts})
    playback.verify()
    assert.deepEqual(sync.reanalysis.items.map(i=>i.id).sort(),[...ids].sort())
    return sync
  }
  const original = strictJSON(data('ai-answers').toString()).sites.filter(s=>ids.includes(s.id))
  assert(original.every(s=>s.proposer.effect==='no-write' && s.reviewer.effect==='no-write'))
  put({[file]:files[file].replace(before,after)})
  const update = await retry(strictJSON(raw.toString()))
  const {reanalysis:result} = update
  assert.deepEqual(result.counts,{proposed:changed.length,'no-write':controls.length})
  const proposed = result.items.filter(i=>i.rule)
  assert.deepEqual(proposed.map(i=>i.id).sort(),changed)
  assert(proposed.every(i=>i.rule.kind==='write' && i.rule.complete &&
    i.rule.targets.length===1 && i.rule.targets[0]==='saleor/product/models.py#ProductVariantChannelListing'))
  const run = (name,args={})=>bus.dispatch(name,args,{root})
  const count = async()=> (await run('model')).model.accesses.filter(e=>ids.includes(e.uncertaintyId)).length
  assert.equal(await count(),0)
  const unchanged = await bus.dispatch('sync',{reanalyze:true},{root,analysts:replay([],[]).analysts})
  assert.equal(unchanged.reanalysis.total,0)
  const bindingIds = result.generated
  const {generationId,reviewDigest,items} = await run('bindings preview',{bindingIds})
  assert(items.every(i=>i.humanRequired))
  const approved = await run('bindings import',{bindingIds,generationId,reviewDigest,actorId:'saleor-benchmark-simulation'})
  assert.equal(approved.factsSha,update.factsSha)
  assert.equal(await count(),changed.length)
  // Restore the input. Replay the old no-write answers only if each current
  // context exactly matches the original one, including its issue ID.
  put({[file]:files[file]})
  const restored = await retry(original)
  assert.deepEqual(restored.reanalysis.counts,{'no-write':ids.length})
  assert.deepEqual([...restored.stale].sort(),changed)
  assert.equal(await count(),0)
  return {file,mutation:mutation.trim(),answersSha256:hash(raw),
    changed,controls,results:result.counts,reanalyzed:result.total,
    repeatedWhenUnchanged:unchanged.reanalysis.total,requiredHuman:items.length,
    edgesBeforeApproval:0,edgesAfterSimulatedApproval:changed.length,
    restored:{results:restored.reanalysis.counts,stale:restored.stale.length,remainingWriteEdges:0}}
}

// Change a single optional backend, keeping every writer and its SQL model
// fixed. Simulate an unavailable provider only for this negative control.
async function storageChange(root,put,files,batch) {
  const file = 'saleor/settings.py', option = '"saleor.core.storages.S3MediaPrivateStorage"'
  assert.equal(files[file].split(option).length,2)
  const ids = batch.items.filter(i=>i.status==='partial').map(i=>i.id).sort()
  assert.equal(ids.length,5)
  // The function supplying this pending opinion also calls a stock update,
  // which can enqueue a webhook payload through the same storage. Its
  // excerpts stay unchanged. A deeper evidence change still needs review.
  const indirect = 'unc_4b55c8eb16a01843'
  assert.equal(batch.items.find(i=>i.id===indirect)?.status,'no-write')
  const previous = frozenSaleorVotes().answers.find(i=>i.id===indirect)
  const calls = []
  const analysts = Object.fromEntries(['proposer','reviewer'].map(role=>[role,{id:role,async analyze(context) {
    if (context.issue.id===indirect) assert.equal(digest(context),previous.contextDigest)
    calls.push([context.issue.id,role,context.issue.storageHints?.some(h=>h.incomplete)])
    throw Error('offline negative control')
  }}]))
  put({[file]:files[file].replace(option,'choose_backend()')})
  const changed = await bus.dispatch('sync',{reanalyze:true},{root,analysts})
  assert.deepEqual([...changed.stale].sort(),ids)
  assert.deepEqual(changed.reanalysis.counts,{failed:6})
  const direct = changed.reanalysis.items.filter(i=>ids.includes(i.id))
  assert.deepEqual(counts(direct,i=>i.status),{failed:5})
  assert.deepEqual(changed.reanalysis.items.map(i=>i.id).sort(),[...ids,indirect].sort())
  assert.equal(changed.reanalysis.written,false)
  assert.deepEqual(calls.filter(([id])=>ids.includes(id)).sort(),ids.flatMap(id=>['proposer','reviewer'].map(role=>[id,role,true])))
  assert.deepEqual(calls.filter(([id])=>id===indirect).sort(),['proposer','reviewer'].map(role=>[indirect,role,undefined]))
  assert.equal(calls.length,12)
  const inspect = async()=>{
    const {model} = await bus.dispatch('model',{},{root})
    const stale = model.uncertainties.filter(u=>ids.includes(u.id))
    assert.equal(stale.length,5)
    assert(stale.every(u=>u.status==='stale' && u.resolution.previousStatus==='partial'))
    assert(!model.accesses.some(a=>ids.includes(a.uncertaintyId)))
    assert.equal(model.uncertainties.find(u=>u.id===indirect)?.status,'pending')
    assert(!model.accesses.some(a=>a.uncertaintyId===indirect))
  }
  await inspect()
  put({[file]:files[file]})
  await bus.dispatch('sync',{},{root})
  await inspect()
  return {file,mutation:'One literal backend replaced by an unresolved call',ids,
    forcedProviderFailure:true,reanalysis:changed.reanalysis.counts,stale:ids.length,
    pendingOpinion:{id:indirect,unchangedInput:previous.contextDigest,status:'pending'},
    afterRestore:{stale:ids.length,writeEdges:0}}
}

export async function validateSaleorAI(checkout,live=false,bindingsOut,repeatPrompt=false) {
  assert.equal(typeof live,'boolean')
  assert(!(live && repeatPrompt),'--prompt-replay cannot be combined with --live')
  const controls = !live && !repeatPrompt
  const mode = live ? ' --live' : repeatPrompt ? ' --prompt-replay' : ''
  const {files,bytes} = sources(checkout)
  checkInherited(files,sample)
  const {outputs,bindings,additional,...report} = await fixture(files,async (root,put)=>{
    const run = (name,args={})=>bus.dispatch(name,args,{root})
    const before = await run('sync',{src:'saleor'})
    const {baseline,inherited,inventory:summary} = await inventory(run)
    // Both alternate modes cover only the original 23 requests. The
    // inherited sample and change experiments retain their own readers.
    const additional = controls ? await trial(root,inherited) : undefined
    const {batch,analysis} = await generate(root,baseline,live,repeatPrompt)
    const {writes,approval} = await approve(run,before,batch)
    const outputs = predictions(baseline,batch.items,writes)
    const bindings = batch.written ? fs.readFileSync(path.join(root,bindingsFile)) : null
    const counterfactual = controls ? await drift(root,put,files,writes) : undefined
    const addedWrite = controls ? await writeChange(root,put,files,baseline) : undefined
    const storageDrift = controls ? await storageChange(root,put,files,batch) : undefined
    const {verdict,staticTruth,calls,uncertainties,diagnostics} = before.builds[0]
    return {saleor,command:'node --max-old-space-size=8192 compiler/test/validate-saleor-ai.mjs --saleor <checkout>'+mode,
      snapshotSha:before.snapshotSha,pluginsSha:before.pluginsSha,factsSha:before.factsSha,sourceSha256,sitesSha256:hash(positions),
      inventory:{...summary,bytes,verdict,staticTruth,calls,uncertainties,diagnostics},
      analysis:{...analysis,...(bindings && {bindingsSha256:hash(bindings)})},approval,
      ...(counterfactual && {counterfactual,addedWrite,storageDrift}),predictionsDigest:digest(outputs),baseline,outputs,bindings,additional}
  })
  // Open the independent labels only after all predictions have been made
  // and fingerprinted, with the analyzer and both analysts out of scope.
  const {saleorReference,scoreSaleorResources} = await import('./saleor-reference.mjs')
  assert.equal(saleorReference.sitesSha256,report.sitesSha256)
  const {reference,targets} = scoreSaleorResources([])
  const scores = Object.fromEntries(Object.entries(outputs).map(([name,rows])=>[name,summarize(rows,scoreSaleorResources)]))
  if (!live) verifyReplay(scores,true)
  if (controls) report.inherited = scoreInherited(additional)
  if (bindingsOut && bindings) fs.writeFileSync(bindingsOut,bindings)
  return {...report,reviewSha256:saleorReference.reviewSha256,originalWarnings:reference,siteResourcePairs:targets.abstained,scores}
}

if (import.meta.main) {
  const {values} = parseArgs({options:{saleor:{type:'string'},out:{type:'string'},
    'bindings-out':{type:'string'},live:{type:'boolean'},'prompt-replay':{type:'boolean'}}})
  const report = await validateSaleorAI(values.saleor,values.live,values['bindings-out'],values['prompt-replay'])
  if (values.out) fs.writeFileSync(values.out,json(report))
  process.stdout.write(json(report))
  if (report.analysis.results.failed) process.exitCode = 2
}
