import { BusinessBindings, validate } from './schema.mjs'
import { digest, ensure, group, stable, strictJSON } from './util.mjs'
import { dependencyDigests, staticCandidates } from './facts.mjs'

const check = (ok, message) => ensure(ok,'INVALID_BINDINGS',message)
const origins = rule => [rule.from].flat()
const destinations = rule => rule.targets ?? [rule.target]

// Nothing in the declaration selects files to open. Every item of evidence
// must already belong to this exact worktree/Git snapshot and build variant.
export function businessContext(text,hashes) {
  const rules = new Map()
  if (text != null) {
    const doc = validate(BusinessBindings,strictJSON(text,'invaria.bindings.json'),'invaria.bindings.json','INVALID_BINDINGS')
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
  return {rules,selectors,indexes:new WeakMap(),direct:new Map(),
    hashes:hashes instanceof Map ? hashes : new Map(Object.entries(hashes ?? {}))}
}

// A policy edit or undo reuses committed inputs. PR comparisons and fresh
// syncs must use *their own* snapshot, including absence of the file.
export function businessInputs(work,store) {
  if (!work.business) {
    const text = work.reuse ? store.bindingsText() : work.bindingsText
    work.business = businessContext(text,text == null ? undefined : work.reuse ? store.files() : work.hashes)
    // A guard can keep its body and still change meaning when an imported
    // constant changes. Reuse the exact L2 dependency calculation on its
    // original graph, even when comparing projections containing extra edges.
    if (work.business.rules.size) for (const {facts,lexical} of work.builds) {
      const cache = lexical ?? new Map()
      work.business.direct.set(facts.variant,dependencyDigests(facts,file=>{
        if (!lexical && !cache.has(file)) cache.set(file,store.lexical(facts.variant,file))
        return cache.get(file)
      }))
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
  function record(ref,allowFile,caller) {
    const s = symbols.get(ref)
    const file = s?.file ?? (allowFile ? ref : undefined)
    const sha = s?.astDigest ?? context.hashes.get(file)
    if (!sha) return false
    // Module-level callers have syntax and imports but no symbol row. A
    // fallback to the file hash alone would miss a changed imported value.
    const scope = caller ?? (s ? ref : file+'#<module>')
    const dependencies = context.direct.get(facts.variant)?.(scope,file)
    observed.push([ref,scope,s?.kind,s?.signature,s?.table,s?.database,sha,dependencies])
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
  return digest(observed)
}

function matches(rule,u) {
  return (!rule.uncertaintyId || u.id===rule.uncertaintyId) &&
    (!rule.expression || u.reason.expression===rule.expression)
}

export function businessDrift(business,u,facts,symbols,context) {
  const rule = context?.rules.get(business.id)
  if (!rule || !facts || business.declarationDigest!==digest(rule)) return 'binding-changed'
  const selected = (context.selectors.get(u.enclosing) ?? [])
    .filter(s=>(s.rule.variant ?? 'default')===facts.variant && matches(s.rule,u))
  const scope = index(context,facts).issues.get(u.enclosing) ?? []
  if (selected.length!==1 || selected[0].rule!==rule || scope.filter(hit=>matches(rule,hit)).length!==1)
    return 'binding-changed'
  if (business.evidenceDigest!==evidenceHash(rule,u,facts,symbols,context)) return 'business-evidence-changed'
}

function select(rule,from,facts,context) {
  const issues = index(context,facts).issues.get(from) ?? []
  const found = issues.filter(u=>matches(rule,u))
  check(found.length===1,rule.id+' needs exactly one matching uncertainty in '+from+' (found '+found.length+')')
  const [u] = found
  check(!['import','range'].includes(u.subject.kind) && u.kind!=='conditional-inactive',
    rule.id+': cannot bind an import, range or inactive branch')
  if (rule.complete) {
    const effect = u.subject.effectBound
    const compatible = u.subject.kind==='call' ? rule.kind==='call' :
      ['access','resource'].includes(u.subject.kind) && rule.kind!=='call'
    check(compatible && (effect==='unknown-effect' || effect==='may-'+rule.kind),
      rule.id+': '+rule.kind+' does not account for '+effect+'; leave this binding partial')
  }
  return u
}

export function* selectedBindings(context,builds) {
  const seen = new Set()
  for (const rule of context.rules.values()) {
    const variant = rule.variant ?? 'default'
    const facts = builds.find(b=>b.variant===variant)?.facts
    check(facts,rule.id+': unknown build variant '+variant)
    for (const from of origins(rule)) {
      const u = select(rule,from,facts,context)
      check(!seen.has(u.id),'Multiple bindings for '+u.id+'; use targets for alternatives')
      seen.add(u.id)
      yield {rule,u,facts}
    }
  }
}

export function ruleFacts(rule,u,facts) {
  const from = u.enclosing, ids = destinations(rule)
  if (u.evidence.candidateSetClosed) {
    const known = new Set(staticCandidates(facts,u))
    check(ids.every(id=>known.has(id)),rule.id+': target outside the closed candidate set')
  }
  return rule.kind==='call' ? {calls:ids.map(to=>({from,to}))} :
    {accesses:ids.map(binding=>({from,binding,kind:rule.kind}))}
}

export function bindEvidence(rule,u,facts,symbols,context) {
  const evidenceDigest = evidenceHash(rule,u,facts,symbols,context)
  check(evidenceDigest,rule.id+': missing evidence in snapshot or build variant: '+rule.evidence.join(', '))
  return {id:rule.id,complete:rule.complete ?? false,evidence:rule.evidence,
    ...(rule.condition && {condition:rule.condition}),declarationDigest:digest(rule),evidenceDigest}
}

// Import checks the claim itself as well as its fingerprints. A matching
// declaration must never authorize different edges, or promote a partial hint.
export function checkBusinessRecord(row,u,facts,context) {
  const b = row.business, rule = context.rules.get(b.id)
  ensure(rule && digest(rule)===b.declarationDigest,'STALE_RESOLUTION',u.id+': binding-changed')
  ensure((rule.variant ?? 'default')===facts.variant && origins(rule).includes(u.enclosing) &&
    select(rule,u.enclosing,facts,context).id===u.id &&
    row.status===(rule.complete?'resolved':'partial') && row.rationale===rule.rationale &&
    b.complete===(rule.complete ?? false) && stable(b.condition)===stable(rule.condition) &&
    stable(b.evidence)===stable(rule.evidence) && stable(row.supplementalFacts)===stable(ruleFacts(rule,u,facts)),
    'INVALID_RESOLUTION','Decision does not match business binding '+b.id)
}
