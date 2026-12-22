import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { bus } from '../commands/index.mjs'
import { bindingsFile, gitFiles } from '../core/snapshot.mjs'
import { digest, group, hash, json, siteOf, stable, strictJSON } from '../core/util.mjs'
import { djangoDecisions, djangoDependencies } from '../plugins/builtin/frameworks/python.mjs'
import { fixture } from './helpers.mjs'

const data = name => fs.readFileSync(new URL('./saleor/'+name+'.json',import.meta.url))
const positions = data('may-write-sites')
const {saleor,sites,scope,effect,sourceSha256} = JSON.parse(positions)
const counts = (rows,key) => Object.fromEntries([...group(rows,key)].map(([k,v])=>[k,v.length]))
const byId = rows => new Map(rows.map(row=>[row.id,row]))

function sources(checkout) {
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

function decisionsFor(facts) {
  const imports = group(facts.imports,d=>d.file)
  const declarations = group(facts.anchors.filter(a=>a.kind==='decl-anchor'),a=>a.file)
  const declared = file=>declarations.get(file) ?? []
  const decisions = []
  for (const [file,anchors] of group(facts.anchors,a=>a.file)) {
    const imported = (imports.get(file) ?? []).flatMap(d=>declared(d.target))
    const extra = djangoDependencies({file,anchors,imported})
    imported.push(...extra.flatMap(declared))
    decisions.push(...djangoDecisions({file,anchors,imported}))
  }
  return decisions
}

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
    const unresolved = pending.get(position(d))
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
  return {baseline,inventory:{
    files:facts.files.length,parseErrors:facts.parseErrors.length,accesses:counts(facts.accesses,a=>a.kind),
    django:counts(decisions,d=>d.kind),verifiedAccesses:terminals.length,
    crossBoundaryMayWrite:issues.length,outsideCohort:outside,
    originalSites:sites.length,originalFiles:new Set(sites.map(s=>s.site.file)).size,
    matched:counts(baseline,r=>r.effect),
    remapped:baseline.filter(r=>r.issueId && r.issueId!==r.id).map(({id,issueId})=>({id,issueId}))
  }}
}

export function replay(rows,ids) {
  const answers = byId(rows)
  assert.equal(answers.size,rows.length)
  assert.deepEqual([...answers.keys()].sort(),[...ids].sort(),'Replay requires exactly the pending issue IDs')
  const checked = new Set()
  const analyst = role => ({
    id:'saleor-replay-'+role,
    async analyze(context) {
      const {id} = context.issue, row = answers.get(id)
      assert.equal(digest(context),row?.contextDigest,'Changed AI context '+id)
      assert(!checked.has(role+id))
      checked.add(role+id)
      return structuredClone(row[role])
    }
  })
  return {analysts:{proposer:analyst('proposer'),reviewer:analyst('reviewer')},
    // analyzeBatch isolates provider failures. Fail the benchmark if a context
    // drifted instead of quietly reporting a provider failure as abstention.
    verify() {
      for (const id of ids) for (const role of ['proposer','reviewer'])
        assert(checked.has(role+id),'Missing or changed AI context '+id+' for '+role)
    }}
}

async function generate(root,baseline,live) {
  const original = new Map(baseline.filter(r=>r.issueId).map(r=>[r.issueId,r.id]))
  const ids = [...original.keys()]
  const raw = live ? undefined : data('ai-answers')
  if (!live) assert.equal(hash(raw),'03102d65ce47918337df064f73d88ddf257f841a28715df5d661ddfebbde9f6a')
  const playback = live ? undefined : replay(strictJSON(raw.toString()).sites,ids)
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
    mode:live?'live':'replay',...(!live && {answersSha256:hash(raw),verifiedContexts:ids.length}),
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
    after = await run('bindings import',{generationId,reviewDigest,actorId:'saleor-benchmark-simulation'})
    assert.equal(after.change.reviewDigest,reviewDigest)
    assert.deepEqual(after.change.imported.sort(),items.map(i=>i.uncertaintyId).sort())
  }
  assert.equal(after.factsSha,before.factsSha)
  const {model} = await run('model')
  const issues = byId(model.uncertainties)
  const accesses = group(model.accesses,a=>a.uncertaintyId)
  const writes = new Map()
  for (const {id,rule} of batch.items) {
    const u = issues.get(id), edges = accesses.get(id) ?? []
    assert.equal(u.staticTruth,'unknown')
    assert.equal(u.status,rule ? (rule.complete?'resolved':'partial') : 'pending')
    if (u.status==='partial') assert.deepEqual(u.businessTargets,rule.targets)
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
    writeSites:writes.size,factsShaUnchanged:true,verdict:after.verdict,staticTruth:after.builds[0].staticTruth,
    accesses:model.accesses.length,diagnostics:model.diagnostics.length
  }}
}

// 'no-write' has meaning only in the opinion columns. A negative opinion
// cannot establish a read, remove a pending issue, or supply an access edge.
export function predictions(baseline,items,writes) {
  const votes = byId(items)
  const opinion = a => a?.effect==='no-write' ? {effect:'no-write'} :
    a?.effect==='write' ? {effect:'write',writeTargets:a.targets,targetsComplete:a.complete} : {effect:'unknown'}
  const combine = decide => baseline.map(({issueId,...row})=>{
    if (!issueId) return row
    const item = votes.get(issueId)
    assert(item,'No result for '+issueId)
    return {...row,...decide(item)}
  })
  const candidate = ({rule}) => rule?.kind==='write' ?
    {effect:'write',writeTargets:rule.targets,targetsComplete:rule.complete} : {effect:'unknown'}
  return {
    l2:combine(()=>({})),
    proposer:combine(i=>opinion(i.proposal)),
    reviewer:combine(i=>opinion(i.review)),
    consensusTriage:combine(i=>i.status==='no-write'?{effect:'no-write'}:candidate(i)),
    writeCandidates:combine(candidate),
    accepted:combine(({id})=>writes.has(id)?{effect:'write',writeTargets:writes.get(id)}:{effect:'unknown'})
  }
}

export function summarize(rows,score) {
  // The reference scorer accepts three negative effects. Use one solely for
  // binary scoring and omit its byEffect table, preserving the actual votes.
  const binary = rows.map(s=>s.effect==='no-write'?{id:s.id,effect:'query'}:s)
  const {decisions,targets,errors} = score(binary)
  const ids = predicate=>errors.filter(predicate).map(e=>e.id)
  return {effects:counts(rows,r=>r.effect),decisions,targets,negativeDecisions:decisions.tn+decisions.fn,
    falsePositives:ids(e=>e.decision==='fp'),falseNegatives:ids(e=>e.decision==='fn'),
    abstainedWrites:ids(e=>e.reason==='abstained' && e.expected.length),
    targetErrors:errors.filter(e=>e.missing?.length || e.extra?.length || e.unreported?.length || e.unverified?.length)}
}

// Only the pinned replay is a regression gate. Re-recording a consistent
// but less accurate archive may not silently change the expected results.
// Keep these expectations separate from inference and the reference scorer.
export function verifyReplay(scores) {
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
    assert.deepEqual([t.tp,t.fp,t.fn,t.exact,t.incomplete,t.wrong,t.unverified],
      [tp,0,0,tp-partial,partial,0,0],name+' write target coverage')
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

export async function validateSaleorAI(checkout,live=false,bindingsOut) {
  assert.equal(typeof live,'boolean')
  const {files,bytes} = sources(checkout)
  const {outputs,bindings,...report} = await fixture(files,async (root,put)=>{
    const run = (name,args={})=>bus.dispatch(name,args,{root})
    const before = await run('sync',{src:'saleor'})
    const {baseline,inventory:summary} = await inventory(run)
    const {batch,analysis} = await generate(root,baseline,live)
    const {writes,approval} = await approve(run,before,batch)
    const outputs = predictions(baseline,batch.items,writes)
    const bindings = batch.written ? fs.readFileSync(path.join(root,bindingsFile)) : null
    const counterfactual = live ? undefined : await drift(root,put,files,writes)
    const addedWrite = live ? undefined : await writeChange(root,put,files,baseline)
    const {verdict,staticTruth,calls,uncertainties,diagnostics} = before.builds[0]
    return {saleor,command:'node --max-old-space-size=8192 compiler/test/validate-saleor-ai.mjs --saleor <checkout>'+(live?' --live':''),
      snapshotSha:before.snapshotSha,pluginsSha:before.pluginsSha,factsSha:before.factsSha,sourceSha256,sitesSha256:hash(positions),
      inventory:{...summary,bytes,verdict,staticTruth,calls,uncertainties,diagnostics},
      analysis:{...analysis,...(bindings && {bindingsSha256:hash(bindings)})},approval,
      ...(counterfactual && {counterfactual,addedWrite}),predictionsDigest:digest(outputs),baseline,outputs,bindings}
  })
  // Open the independent labels only after all predictions have been made
  // and fingerprinted, with the analyzer and both analysts out of scope.
  const {saleorReference,scoreSaleor} = await import('./saleor-reference.mjs')
  assert.equal(saleorReference.sitesSha256,report.sitesSha256)
  const {reference} = scoreSaleor([])
  const scores = Object.fromEntries(Object.entries(outputs).map(([name,rows])=>[name,summarize(rows,scoreSaleor)]))
  if (!live) {
    verifyReplay(scores)
    assert.deepEqual(report.inventory.outsideCohort,[],'New cross-boundary may-write sites need independent review')
  }
  if (bindingsOut && bindings) fs.writeFileSync(bindingsOut,bindings)
  return {...report,reviewSha256:saleorReference.reviewSha256,originalWarnings:reference,scores}
}

if (import.meta.main) {
  const {values} = parseArgs({options:{saleor:{type:'string'},out:{type:'string'},
    'bindings-out':{type:'string'},live:{type:'boolean'}}})
  const report = await validateSaleorAI(values.saleor,values.live,values['bindings-out'])
  if (values.out) fs.writeFileSync(values.out,json(report))
  process.stdout.write(json(report))
  if (report.analysis.results.failed) process.exitCode = 2
}
