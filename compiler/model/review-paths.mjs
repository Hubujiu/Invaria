import { staticCandidates } from '../core/facts.mjs'
import { group, unique } from '../core/util.mjs'
import { effectKernel } from './effects.mjs'
import { pending } from './projection.mjs'
import { branchSite, branchIndex } from './branches.mjs'

const { alternatives, inDispatch, walk } = effectKernel
// Policy IDs cannot contain a colon. Use one additional reachability tag
// to find just the paths with a context-sensitive argument.
const parameter = ':parameter'
const original = u=>pending(u) ? u : {...u,status:'pending'}

function protect(u,entities) {
  if (!entities.length) return
  if (u.scope!=='CRITICAL_PROTECTED') {
    u.scopeBeforePropagation = u.scope
    u.scope = 'CRITICAL_PROTECTED'
  }
  u.entities = unique([...u.entities,...entities])
}

// A parameter dispatch, by itself, supplies no evidence of a writer in
// another module. It can nevertheless make an owner-local entry's authority
// relevant. A file operation cannot use a directory or a path value as proof.
function openOperation(facts,u) {
  const {flow,candidateSetClosed} = u.evidence
  if (u.kind==='conditional-inactive' || candidateSetClosed || flow?.targets.length || staticCandidates(facts,u).length) return
  if (u.subject.kind==='access' && u.subject.effectBound==='may-write') return flow?.resourceKind
  if (u.subject.kind==='call' && ['dynamic-dispatch','dynamic-key','reflection'].includes(u.kind) &&
      ['may-call','unknown-effect'].includes(u.subject.effectBound) && flow?.role!=='receiver') return 'call'
}

// Module membership alone does not make an in-memory value visible to an
// unrelated runtime. Scope this fallback to the binding, its public entries
// and owner code that can actually reach it. A shared resource, missing
// runtime information or a concrete cross-runtime edge stays in review.
function entryVisibility(facts,{home,symbols,byBinding,databaseEntities},sites) {
  const runtime = new Map(facts.files.filter(f=>f.language).map(f=>[f.file,
    f.runtimeGroup ? 'group:'+f.runtimeGroup : f.language]))
  const visible = new Map(), entries = new Map()
  for (const e of byBinding.values()) {
    const binding = symbols.get(e.binding)
    const groups = new Set([runtime.get(binding.file)])
    const shared = binding.kind==='resource' || databaseEntities.has(e.id)
    for (const id of e.targets) {
      groups.add(runtime.get(symbols.get(id)?.file))
      if (!id) continue
      if (!entries.has(id)) entries.set(id,[])
      entries.get(id).push(e.id)
    }
    visible.set(e.id,{owner:e.owner,groups,shared})
  }
  function observe(symbol,entity) {
    const site = sites.get(symbol)
    if (site && !pending(site)) return
    const file = site?.site.file ?? symbols.get(symbol)?.file
    const {owner,groups} = visible.get(entity)
    if (home.get(file)===owner) groups.add(runtime.get(file))
  }
  function contact({from,to}) {
    for (const id of entries.get(to) ?? []) observe(from,id)
  }
  function includes(file,entity) {
    const group = runtime.get(file), {groups,shared} = visible.get(entity)
    return shared || !group || groups.has(undefined) || groups.has(group)
  }
  return {runtime,observe,contact,includes}
}

// Intersect the authorizations of public entries reaching each open site.
// Traversal stops at an owner boundary just as it does for entry witnesses.
// A cycle can remove authorities but cannot add them back.
function openEntries(open,edges,sites,context,visibility) {
  const {home,symbols,byBinding} = context
  const affected = new Set([...open.keys()].map(u=>u.module))
  const owners = group([...byBinding.values()].filter(e=>affected.has(e.owner)),e=>e.owner)
  if (![...owners.values()].some(rows=>rows.length>1)) return
  const owner = id=>sites.get(id)?.module ?? home.get(symbols.get(id)?.file)
  const local = edges.filter(e=>owner(e.from)===owner(e.to))
  const outgoing = group(local,e=>e.from)
  const allowed = new Map(), queue = []
  function visit(id,permissions) {
    const previous = allowed.get(id)
    const next = previous ? previous.intersection(permissions) : permissions
    if (previous && next.size===previous.size) return
    allowed.set(id,next)
    queue.push(id)
  }
  for (const entities of owners.values()) {
    if (entities.length<2) continue
    const grants = new Map()
    for (const e of entities) for (const entry of e.targets) if (entry) {
      if (!grants.has(entry)) grants.set(entry,new Set())
      grants.get(entry).add(e.id)
    }
    for (const [entry,permissions] of grants) visit(entry,permissions)
  }
  for (const from of queue) for (const e of outgoing.get(from) ?? []) visit(e.to,allowed.get(from))
  function mark(u,kind,permissions,file) {
    if (!permissions) return
    const siblings = (owners.get(u.module) ?? []).filter(e=>!permissions.has(e.id) &&
      visibility.includes(file,e.id) &&
      (kind==='call' || symbols.get(e.binding)?.location?.kind===kind)).map(e=>e.id)
    const extra = siblings.filter(id=>!u.entities.includes(id))
    if (extra.length) u.entryScopeOnly = unique([...(u.entryScopeOnly ?? []),...extra])
    protect(u,siblings)
  }
  for (const [u,kind] of open) mark(u,kind,allowed.get(u.id),u.site.file)
  // If a reviewed choice cut the last route to a gap, the rule now holds
  // under that choice. Preserve its ID as a premise of the static answer.
  const decisions = [...sites.values()].filter(u=>!pending(u) && !open.has(u))
  if (!decisions.length) return
  const callers = group([...local,...decisions.map(u=>({from:u.enclosing,to:u.id}))],e=>e.to)
  // A decision may close a remote callback. Its premise depends on the
  // runtime of the gap, which can differ from the decision's own site.
  const gaps = group(open.keys(),u=>JSON.stringify([open.get(u),visibility.runtime.get(u.site.file)]))
  for (const items of gaps.values()) {
    const [gap] = items
    const reached = new Set(items.map(u=>u.id))
    for (const to of reached) for (const e of callers.get(to) ?? []) reached.add(e.from)
    for (const u of decisions) if (reached.has(u.id)) mark(u,open.get(gap),allowed.get(u.enclosing),gap.site.file)
  }
}

// The reverse relation sees the union of a shared helper's arguments.
// Only where that union might matter, replay the same argument transfers
// as an effects query. A clipped search cannot exclude any known target.
function contextual(model,facts,{symbols,byBinding}) {
  const view = {...facts,uncertainties:model.uncertainties}
  const graph = {symbols,byCaller:group(model.uncertainties,u=>u.enclosing),
    outgoing:group([...model.calls.map(c=>({...c,kind:'call'})),...model.accesses.map(a=>({...a,to:a.binding}))],e=>e.from)}
  const cache = new Map()
  return (u,entities)=>{
    const seen = new Set()
    for (const edge of alternatives(view,graph,original(u))) {
      if (edge.kind!=='call') { seen.add(byBinding.get(edge.to)?.id); continue }
      const key = JSON.stringify([edge.to,edge.dispatchRanges,facts.branches && branchSite(edge)])
      if (!cache.has(key)) {
        const {clipped,limits,hits} = walk(view,graph,[edge.to],64,'possible',edge)
        cache.set(key,clipped || limits.size ? null : unique([...hits.values()]
          .map(hit=>byBinding.get(hit.edge.to)?.id).filter(Boolean)))
      }
      const ids = cache.get(key)
      if (!ids) return entities
      for (const id of ids) seen.add(id)
    }
    return entities.filter(id=>seen.has(id))
  }
}

// The review relation is separate from the confirmed graph. A site is a
// separate node so two alternatives in one function never inherit one
// another's writes. A restricted dispatch follows the receiver's selected
// statements only. Its callees can in turn use their entire bodies.
export function extendReview(model,facts,context,store) {
  const {symbols,byBinding} = context
  if (!byBinding.size || !model.uncertainties.length) return
  const open = new Map(), links = [], sites = new Map(), shared = new Map()
  const seeds = []
  const selectors = branchIndex(facts.branches)
  let bodies
  function access(from,binding) {
    const e = byBinding.get(binding)
    if (e) seeds.push([from,e.id])
  }
  for (const a of model.accesses) access(a.from,a.binding)
  for (const u of model.uncertainties) {
    const kind = openOperation(facts,u)
    if (kind) open.set(u,kind)
    const from = u.id
    const prior = seeds.length
    const targets = new Set()
    let specialized = false
    // Retain a reviewed operation's own static assumptions. Its surrounding
    // function cannot use the withdrawn alternative as a continuation.
    for (const edge of alternatives(facts,{symbols},original(u))) {
      if (edge.kind!=='call') {
        access(from,edge.to)
        continue
      }
      if (selectors?.actuals.has(branchSite(edge))) specialized = true
      if (!edge.dispatchRanges) {
        targets.add(edge.to)
        continue
      }
      bodies ??= group([...model.calls,...model.accesses,
        ...model.uncertainties.filter(pending).map(x=>({...x.site,from:x.enclosing,to:x.id}))],e=>e.from)
      for (const step of bodies.get(edge.to) ?? []) if (inDispatch(edge.dispatchRanges,step)) {
        if (step.to) targets.add(step.to)
        else access(from,step.binding)
      }
    }
    if (!targets.size && seeds.length===prior && !kind) continue
    sites.set(from,u)
    if (pending(u) || kind) links.push({from:u.enclosing,to:from})
    if (pending(u) && (specialized || u.evidence.flow?.parameter && !u.evidence.flow.truncated)) seeds.push([from,parameter])
    // Intern repeated wide target lists without truncating any alternatives.
    // Use a site as representative only when it has no independent effects.
    if (pending(u) && targets.size>16 && seeds.length===prior) {
      const key = JSON.stringify([u.module,...targets])
      if (shared.has(key)) { links.push({from,to:shared.get(key)}); continue }
      shared.set(key,from)
    }
    for (const to of targets) links.push({from,to})
  }
  if (!sites.size) return
  const edges = [...model.calls,...links]
  const visibility = open.size && byBinding.size>1 && entryVisibility(facts,context,sites)
  if (visibility) {
    for (const edge of edges) visibility.contact(edge)
    for (const ref of facts.references) visibility.contact(ref)
  }
  if (seeds.length) {
    const reached = new Map(), transfer = new Set()
    let filter
    for (const {symbol,entity} of store.upstream(edges,seeds)) {
      if (visibility && entity!==parameter) visibility.observe(symbol,entity)
      if (!sites.has(symbol)) continue
      if (entity===parameter) { transfer.add(symbol); continue }
      if (!reached.has(symbol)) reached.set(symbol,[])
      reached.get(symbol).push(entity)
    }
    for (const [id,entities] of reached) {
      const u = sites.get(id)
      const extra = entities.filter(id=>!u.entities.includes(id))
      if (!extra.length) continue
      if (transfer.has(id)) filter ??= contextual(model,facts,context)
      protect(u,transfer.has(id) ? filter(u,extra) : extra)
    }
  }
  if (visibility) openEntries(open,edges,sites,context,visibility)
}
