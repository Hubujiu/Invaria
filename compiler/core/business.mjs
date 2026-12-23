import { matchesEffect } from './relations.mjs'
import { coversStorage } from './resources.mjs'
import { reviewCoverage } from './review/context.mjs'
import { accountsForOperation } from './approval.mjs'
import { BusinessBindings, validate } from './schema.mjs'
import { digest, ensure, group, stable, strictJSON } from './util.mjs'
import { dependencyDigests, evidenceDigest, operationTargets, resourceEvidence, staticCandidates, withinCandidates } from './facts.mjs'
import { downstreamEvidence } from './transitive-evidence.mjs'
import { localReview, reviewFiles } from './review-files.mjs'

const check = (ok, message) => ensure(ok,'INVALID_BINDINGS',message)
const origins = rule => [rule.from].flat()
const destinations = rule => rule.targets ?? [rule.target]

// Nothing in the declaration selects files to open. Every item of evidence
// must already belong to this exact worktree/Git snapshot and build variant.
export function businessContext(text,hashes) {
  const rules = new Map()
  let inputs
  if (text != null) {
    const doc = validate(BusinessBindings,strictJSON(text,'invaria.bindings.json'),'invaria.bindings.json','INVALID_BINDINGS')
    inputs = doc.reviewFiles
    let count = 0, bytes = 0
    for (const rule of doc.bindings) {
      const {id,uncertaintyId} = rule
      check(!rules.has(id),'Duplicate binding id ' + id)
      const size = origins(rule).length
      check(size===1 || !uncertaintyId,id + ': an uncertaintyId belongs to one enclosing symbol')
      count += size
      bytes += size * Buffer.byteLength(JSON.stringify(rule))
      check(count<=512 && bytes<=4*1024*1024,'Too many expanded bindings')
      rules.set(id,rule)
    }
  }
  const selectors = group([...rules.values()].flatMap(rule=>origins(rule).map(from=>({rule,from}))),r=>r.from)
  return {rules,selectors,local:reviewFiles(inputs),indexes:new WeakMap(),direct:new Map(),downstream:new Map(),coverage:new WeakMap(),
    hashes:hashes instanceof Map ? hashes : new Map(Object.entries(hashes ?? {}))}
}

// A policy edit or undo reuses committed inputs. PR comparisons and fresh
// syncs must use *their own* snapshot, including absence of the file.
export function businessInputs(work,store,prepare=false) {
  if (!work.business) {
    const text = work.reuse ? store.bindingsText() : work.bindingsText
    work.business = businessContext(text,text == null && !prepare ? undefined : work.reuse ? store.files() : work.hashes)
    // Direct decisions can have an independent review even without a
    // published declaration (e.g. disagreement). Read receipts on demand.
    let receipts
    Object.defineProperty(work.business,'reviewInputs',{get:()=>receipts ??= store.reviewInputs()})
    // A guard can keep its body and still change meaning when an imported
    // constant changes. Reuse the exact L2 dependency calculation on its
    // original graph, even when comparing projections containing extra edges.
    if (work.business.rules.size || prepare) for (const {facts,lexical} of work.builds) {
      const cache = lexical ?? new Map()
      const lookup = file=>{
        if (!lexical && !cache.has(file)) cache.set(file,store.lexical(facts.variant,file))
        return cache.get(file)
      }
      const direct = dependencyDigests(facts,lookup)
      // Use the same L2 material as context generation. No network, working
      // tree reads, prior answers or approved edges enter this calculation.
      const snapshot = work.reuse ? store : {source:file=>work.sources?.[file],lexical:(_,file)=>lookup(file)}
      work.business.coverage.set(facts,reviewCoverage(facts,snapshot,work.business.local.excluded))
      work.business.direct.set(facts.variant,direct)
      work.business.downstream.set(facts.variant,downstreamEvidence(facts,lookup,direct,work.business.hashes))
    }
  }
  return work.business
}

// Index only original calls and references, never edges accepted through a
// different resolution. Projected PR graphs can contain both kinds.
function index(context,facts) {
  if (!context.indexes.has(facts)) {
    const incoming = group([...facts.calls,...facts.references].filter(e=>!e.uncertaintyId),e=>e.to)
    const issues = group(facts.uncertainties,u=>u.enclosing)
    context.indexes.set(facts,{incoming,issues})
  }
  return context.indexes.get(facts)
}

function evidenceHash(rule,u,facts,symbols,context) {
  const observed = []
  const roots = new Set([u.enclosing]), files = new Set()
  function record(ref,allowFile,caller) {
    const s = symbols.get(ref)
    const file = s?.file ?? (allowFile ? ref : undefined)
    const sha = s?.astDigest ?? context.hashes.get(file)
    if (!sha) return false
    // Module-level callers have syntax and imports but no symbol row. A
    // fallback to the file hash alone would miss a changed imported value.
    const scope = caller ?? (s ? ref : file+'#<module>')
    roots.add(scope)
    if (!s && !caller) files.add(file)
    const dependencies = context.direct.get(facts.variant)?.(scope,file)
    // Imported provider bindings inside a cited helper can change even
    // when its body and the previously selected implementation survive.
    const providers = (index(context,facts).issues.get(scope) ?? []).filter(i=>i.providerSymbols?.length || i.providerWrites?.length)
      .map(i=>[i.dependencyDigest,evidenceDigest(i,{},symbols)])
    observed.push([ref,scope,s?.kind,s?.signature,s?.table,s?.database,sha,dependencies,
      ...resourceEvidence(s,symbols),...providers])
    return true
  }
  for (const ref of rule.evidence) if (!record(ref,true)) return
  // A target may have an AST even when the caller has none, and vice versa.
  for (const ref of destinations(rule)) if (!record(ref,false)) return
  if (rule.complete) {
    // A new upstream route can bypass an unchanged allowlist. Bind the set
    // and bodies of known direct callers in addition to declared evidence.
    const input = index(context,facts).incoming.get(u.enclosing) ?? []
    for (const from of [...new Set(input.map(e=>e.from))].sort()) {
      if (!record(from,false) && !record(from.split('#')[0],true,from)) return
    }
  }
  const downstream = context.downstream.get(facts.variant)?.(roots,files)
  if (downstream?.length) observed.push(['downstream',downstream])
  const review = localReview(context,u,facts,symbols,destinations(rule),rule.evidence)
  if (review) observed.push(['local-review',review.digest])
  return digest(observed)
}

function matches(rule,u) {
  return (!rule.uncertaintyId || u.id===rule.uncertaintyId) &&
    (!rule.expression || u.reason.expression===rule.expression)
}

export function bindingsFor(context,u,variant) {
  return (context.selectors.get(u.enclosing) ?? []).map(s=>s.rule)
    .filter(rule=>(rule.variant ?? 'default')===variant && matches(rule,u))
}

// A checkout can have a generated proposal with no local receipts. A
// disagreement can conversely leave only a receipt and no declaration.
export const reviewed = (context,u,variant)=>!!(context && (context.reviewInputs?.has(u.id) ||
  bindingsFor(context,u,variant).some(rule=>rule.analysis)))

// Both readers can agree on a claim that the evidence cannot support.
// Apply the same coverage test when generating, importing, and revisiting
// an old managed rule. A human's separate direct observation stays distinct.
export function proposalGaps(rule,u,facts,symbols,context,input) {
  const ids = destinations(rule), gaps=[]
  const resource = symbols.get(u.subject.targetSymbol)
  const {missingLinkKey,flow,inputGaps,dispatchWindows,dispatchInvalidated} = u.evidence
  if (missingLinkKey) gaps.push('missing-link')
  if (flow || inputGaps) gaps.push('open-inputs')
  if (dispatchWindows || dispatchInvalidated) gaps.push('limited-dispatch')
  if (u.subject.viaModule || u.classReceiver || u.providerWrites?.length || u.providerModules?.length ||
      resource?.inherited && resource.fileFields?.length) gaps.push('open-provider')
  const review = context.coverage.get(facts)?.(u,input)
  if (!review) gaps.push('incomplete-context')
  else {
    const cited = new Set(rule.evidence)
    if (!ids.every(id=>review.targets.has(id))) gaps.push('unseen-target')
    if (review.sources.some(s=>!cited.has(s.file) && !cited.has(s.symbol))) gaps.push('missing-citation')
    if (!coversStorage(u,review.storage,rule.kind,ids,symbols)) gaps.push('storage-coverage')
  }
  if (localReview(context,u,facts,symbols,ids,rule.evidence)) gaps.push('local-review')
  if (!operationTargets(facts,u).every(id=>ids.includes(id))) gaps.push('omitted-target')
  if (!matchesEffect(u,rule.kind)) gaps.push('effect-mismatch')
  else if (!withinCandidates(facts,u,ids) ||
      !accountsForOperation(u,'resolved',ruleFacts(rule,u,facts),symbols)) gaps.push('operation-coverage')
  return gaps
}

// A generated proposal may wait for review across several syncs. Seal its
// inputs before it is accepted, when no resolution yet exists to expire.
// These hashes detect drift, not reviewer identity or authorship.
export function proposalBasis(rule,u,facts,symbols,context) {
  if (rule.complete && proposalGaps(rule,u,facts,symbols,context).length) return
  const evidence = evidenceHash(rule,u,facts,symbols,context)
  if (!evidence) return
  return digest([u.id,u.astDigest ?? u.codeDigest,u.dependencyDigest,
    evidenceDigest(u,{},symbols),staticCandidates(facts,u),evidence])
}

// An opinion without a declaration has no targets or additional callers
// to bind. Its evidence can change outside the excerpts sent to a model.
// Seal those local inputs with the same checks used for a pending draft.
export function opinionEvidence(input,votes) {
  // A reader may cite an entire file even if the excerpts supplied only
  // its individual definitions. Seal that explicit citation too.
  const refs = input.sources.map(s=>s.symbol ?? s.file)
  for (const vote of [votes?.proposal,votes?.review]) refs.push(...(vote?.evidence ?? []))
  return [...new Set(refs)]
}

export function opinionBasis(input,u,facts,symbols,context,votes) {
  const evidence = opinionEvidence(input,votes)
  return proposalBasis({evidence,targets:[]},u,facts,symbols,context)
}

export function managedProposal(rule) {
  const {analysis,...body} = rule
  if (!analysis || !rule.uncertaintyId || rule.id!=='ai.'+rule.uncertaintyId ||
      typeof rule.from!=='string' || analysis.proposer===analysis.reviewer) return false
  const {declarationDigest,...meta} = analysis
  return declarationDigest===digest([body,meta])
}

// A local review can disagree with an earlier draft even after the source
// was restored byte-for-byte. A clean checkout has no local opinions and
// still verifies the declaration and its evidence against its own snapshot.
export const superseded = (rule,receipt) => !!(rule.analysis && receipt &&
  (!receipt.published || receipt.declarationDigest && receipt.declarationDigest!==rule.analysis.declarationDigest))

export function checkLatestReview(rule,context) {
  ensure(!superseded(rule,context.reviewInputs?.get(rule.uncertaintyId)),
    'STALE_PROPOSAL',rule.id+': superseded by a later review; regenerate before approval')
}

export function businessDrift(business,u,facts,symbols,context) {
  const rule = context?.rules.get(business.id)
  if (!rule || !facts || business.declarationDigest!==digest(rule)) return 'binding-changed'
  // Undo can restore an earlier approval without going through import.
  if (superseded(rule,context.reviewInputs?.get(u.id))) return 'review-superseded'
  const selected = bindingsFor(context,u,facts.variant)
  const scope = index(context,facts).issues.get(u.enclosing) ?? []
  if (selected.length!==1 || selected[0]!==rule || scope.filter(hit=>matches(rule,hit)).length!==1)
    return 'binding-changed'
  if (business.evidenceDigest!==evidenceHash(rule,u,facts,symbols,context)) return 'business-evidence-changed'
  if (rule.analysis && rule.complete && proposalGaps(rule,u,facts,symbols,context).length) return 'review-required'
}

function select(rule,from,facts,context) {
  const issues = index(context,facts).issues.get(from) ?? []
  const found = issues.filter(u=>matches(rule,u))
  check(found.length===1,rule.id+' needs exactly one matching uncertainty in '+from+' (found '+found.length+')')
  const [u] = found
  check(!['import','range'].includes(u.subject.kind) && u.kind!=='conditional-inactive',
    rule.id+': cannot bind an import, range or inactive branch')
  if (rule.complete) check(matchesEffect(u,rule.kind),
    rule.id+': '+rule.kind+' does not account for '+u.subject.effectBound+'; leave this binding partial')
  return u
}

export function* selectedBindings(context,builds,bindingIds,orphaned) {
  const selected = new Set(bindingIds)
  for (const id of selected) check(context.rules.has(id),'Unknown binding '+id)
  const seen = new Set()
  for (const rule of context.rules.values()) {
    if (selected.size && !selected.has(rule.id)) continue
    const variant = rule.variant ?? 'default'
    const facts = builds.find(b=>b.variant===variant)?.facts
    if (orphaned && !selected.size && managedProposal(rule) &&
        (!facts || !index(context,facts).issues.get(rule.from)?.some(u=>matches(rule,u)))) {
      orphaned.push(rule.id)
      continue
    }
    check(facts,rule.id+': unknown build variant '+variant)
    for (const from of origins(rule)) {
      const u = select(rule,from,facts,context)
      check(!seen.has(u.id) && bindingsFor(context,u,variant).length===1,'Multiple bindings for '+u.id+'; use targets for alternatives')
      seen.add(u.id)
      yield {rule,u,facts}
    }
  }
}

export function ruleFacts(rule,u,facts) {
  const from = u.enclosing, ids = destinations(rule)
  check(withinCandidates(facts,u,ids),rule.id+': target outside the closed candidate set')
  return rule.kind==='call' ? {calls:ids.map(to=>({from,to}))} :
    {accesses:ids.map(binding=>({from,binding,kind:rule.kind}))}
}

export function bindEvidence(rule,u,facts,symbols,context) {
  const evidenceDigest = evidenceHash(rule,u,facts,symbols,context)
  check(evidenceDigest,rule.id+': missing evidence in snapshot or build variant: '+rule.evidence.join(', '))
  if (rule.analysis || /^ai\.unc_[0-9a-f]{16,64}$/.test(rule.id)) {
    check(managedProposal(rule),rule.id+': edited AI proposal; review as a manual binding or regenerate')
    ensure(proposalBasis(rule,u,facts,symbols,context)===rule.analysis.basisDigest,
      'STALE_PROPOSAL',rule.id+': analysis evidence changed; regenerate before approval')
  }
  return {id:rule.id,complete:rule.complete ?? false,evidence:rule.evidence,
    ...(rule.analysis && {analysis:rule.analysis}),
    ...(rule.condition && {condition:rule.condition}),declarationDigest:digest(rule),evidenceDigest}
}

// Import checks the claim itself as well as its fingerprints. A matching
// declaration must never authorize different edges, or promote a partial hint.
export function checkBusinessRecord(row,u,facts,context,symbols) {
  const b = row.business, rule = context.rules.get(b.id)
  ensure(rule && digest(rule)===b.declarationDigest,'STALE_RESOLUTION',u.id+': binding-changed')
  if (rule.analysis || /^ai\.unc_[0-9a-f]{16,64}$/.test(rule.id)) {
    bindEvidence(rule,u,facts,symbols,context)
    checkLatestReview(rule,context)
  }
  ensure((rule.variant ?? 'default')===facts.variant && origins(rule).includes(u.enclosing) &&
    select(rule,u.enclosing,facts,context).id===u.id &&
    row.status===(rule.complete?'resolved':'partial') && row.rationale===rule.rationale &&
    b.complete===(rule.complete ?? false) && stable(b.condition)===stable(rule.condition) &&
    stable(b.analysis)===stable(rule.analysis) && stable(b.evidence)===stable(rule.evidence) &&
    stable(row.supplementalFacts)===stable(ruleFacts(rule,u,facts)),
    'INVALID_RESOLUTION','Decision does not match business binding '+b.id)
}
