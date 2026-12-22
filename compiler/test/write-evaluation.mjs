import assert from 'node:assert/strict'
import { digest, group } from '../core/util.mjs'
import { django, djangoDecisions } from '../plugins/builtin/frameworks/python.mjs'

const counts = (rows,key) => Object.fromEntries([...group(rows,key)].map(([k,v])=>[k,v.length]))
const byId = rows => new Map(rows.map(row=>[row.id,row]))

// A new analysis replaces only changed inputs. It cannot silently drop an
// old review, overwrite an unchanged vote or duplicate a site in a round.
export function updateVotes(original,updated,added=0) {
  const rows = byId(original)
  assert.equal(rows.size,original.length)
  assert.equal(byId(updated).size,updated.length)
  for (const row of updated) {
    assert.notEqual(rows.get(row.id)?.contextDigest,row.contextDigest,'Repeated input '+row.id)
    rows.set(row.id,row)
  }
  assert.equal(rows.size,original.length+added)
  return [...rows.values()]
}

export function decisionsFor(facts) {
  const imports = group(facts.imports,d=>d.file)
  const declarations = group(facts.anchors.filter(a=>a.kind==='decl-anchor'),a=>a.file)
  const declared = file=>declarations.get(file) ?? []
  // Match L2's input even when another module replaces a manager without
  // being imported by the caller. Otherwise a pending call can look lazy.
  const supplement = django.indexDeclarations(facts)
  const decisions = []
  for (const [file,anchors] of group(facts.anchors,a=>a.file)) {
    const imported = (imports.get(file) ?? []).flatMap(d=>declared(d.target))
    const extra = django.declarationDependencies({file,anchors,imported})
    const additional = supplement({file,anchors,imported,extra,declarations:declared})
    imported.push(...extra.flatMap(declared),...additional)
    decisions.push(...djangoDecisions({file,anchors,imported}))
  }
  return decisions
}

export function replay(rows,ids,prefix='saleor-replay') {
  const answers = byId(rows)
  assert.equal(answers.size,rows.length)
  assert.deepEqual([...answers.keys()].sort(),[...ids].sort(),'Replay requires exactly the pending issue IDs')
  const checked = new Set()
  const analyst = role => ({
    id:prefix+'-'+role,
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

export function forecast(baseline,items) {
  // No simulated approval on independent samples. The observed status
  // of each opinion is needed to re-score without running the analyzer.
  const {accepted,...outputs} = predictions(baseline,items,new Map())
  return {outputs,predictionsDigest:digest(outputs),results:counts(items,i=>i.status),
    statusById:Object.fromEntries(items.map(i=>[i.id,i.status])),
    votesDigest:digest(items.map(i=>[i.id,i.proposal,i.review]))}
}

export const operations = ({prefixes=[],...last})=>[...prefixes,last]

// The reviewer answers for one method, the independent sample labels
// the whole expression. A positive prefix cannot be cancelled by a lazy
// builder. A negative conclusion needs evidence for every operation.
export function aggregateChain(id,steps) {
  assert(steps.length && steps.every(s=>['unknown','write','query','read','lock','no-write'].includes(s.effect)),
    'Missing or unexpected operation on '+id)
  const writes = steps.filter(s=>s.effect==='write')
  const unknown = steps.some(s=>s.effect==='unknown')
  if (writes.length) return {id,effect:'write',
    writeTargets:[...new Set(writes.flatMap(s=>s.writeTargets))].sort(),
    targetsComplete:!unknown && writes.every(s=>s.targetsComplete!==false)}
  return {id,effect:unknown?'unknown':'no-write'}
}

export function forecastChains(baseline,items) {
  const groups = baseline.map(operations)
  const {outputs,...summary} = forecast(groups.flat(),items)
  for (const [name,rows] of Object.entries(outputs)) {
    let at = 0
    outputs[name] = groups.map((steps,i)=>{
      const start = at
      at += steps.length
      return steps.length===1 ? rows[start] : aggregateChain(baseline[i].id,rows.slice(start,at))
    })
    assert.equal(at,rows.length)
  }
  return {...summary,outputs,predictionsDigest:digest(outputs)}
}

// Reconstruct only the scored fields. Do not manufacture an approvable
// business rule, nor infer a decision from agreement on the method name.
export function recordedItems(answers,statusById) {
  const votes = byId(answers)
  assert.equal(votes.size,answers.length)
  assert.deepEqual([...votes.keys()].sort(),Object.keys(statusById).sort())
  return Object.entries(statusById).map(([id,status])=>{
    const {proposer:proposal,reviewer:review} = votes.get(id)
    const item = {id,status,proposal,review}
    const a = [...proposal.targets].sort(), b = [...review.targets].sort()
    if ([proposal.effect,review.effect].includes('unknown')) assert.equal(status,'abstained')
    else if (proposal.effect!==review.effect || digest(a)!==digest(b)) assert.equal(status,'disputed')
    else if (proposal.effect==='no-write') assert.equal(status,'no-write')
    else {
      assert(['partial','proposed'].includes(status))
      if (status==='proposed') assert(proposal.complete && review.complete)
      item.rule = {targets:a,kind:proposal.effect,complete:status==='proposed'}
    }
    return item
  })
}

export function summarize(rows,score) {
  // The reference scorer accepts three negative effects. Use one solely for
  // binary scoring and omit its byEffect table, preserving the actual votes.
  const binary = rows.map(s=>s.effect==='no-write'?{...s,effect:'query'}:s)
  const {decisions,targets,errors} = score(binary)
  const ids = predicate=>errors.filter(predicate).map(e=>e.id)
  return {effects:counts(rows,r=>r.effect),decisions,targets,negativeDecisions:decisions.tn+decisions.fn,
    falsePositives:ids(e=>e.decision==='fp'),falseNegatives:ids(e=>e.decision==='fn'),
    abstainedWrites:ids(e=>e.expectedWrite && (e.reason==='abstained' || e.reason==='missing-prediction')),
    targetErrors:errors.filter(e=>e.missing?.length || e.extra?.length || e.unreported?.length || e.unverified?.length)}
}
