import { locationKind, openPath } from '../core/approval.mjs'
import { operationTargets } from '../core/facts.mjs'
import { group, unique } from '../core/util.mjs'
import { effectKernel } from './effects.mjs'
import { pending } from './projection.mjs'
import { parameterKey, pathParameter, argumentIndex, transfer, argumentValues } from './arguments.mjs'
import { admits, argumentsFor, branchSite, valueKey, visitArguments } from './branches.mjs'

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
  if (u.kind==='conditional-inactive' || candidateSetClosed || operationTargets(facts,u).length) return
  // A different caller supplying a known callback does not close an
  // externally supplied parameter. Check that invocation during traversal.
  const input = flow?.parameter || flow?.unboundInputs || u.subject.parameter
  if (flow?.targets.length && !input) return
  const write = u.subject.kind==='access' && u.subject.effectBound==='may-write'
  if (write && openPath(flow)) return 'path'
  if (write && flow?.resourceKind) return flow.resourceKind
  // Only an observed write or a modeled mutating method establishes a
  // memory operation. The spelling of an arbitrary method is insufficient.
  if (input && flow?.role==='receiver' &&
      (write || u.subject.kind==='call' && flow.effects?.some(e=>e.kind==='write'))) return 'memory'
  if (u.subject.kind==='call' && ['dynamic-dispatch','dynamic-key','mutable-alias','reflection'].includes(u.kind) &&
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
    // Some receivers name the file directly on a state slot. The same
    // storage is visible to other runtimes even without a derived resource.
    const location = locationKind(binding)
    const shared = binding.kind==='resource' || !!location || databaseEntities.has(e.id)
    const memory = !shared && binding.kind==='state' && !['number','boolean','null'].includes(binding.valueKind)
    for (const id of e.targets) {
      groups.add(runtime.get(symbols.get(id)?.file))
      if (!id) continue
      if (!entries.has(id)) entries.set(id,[])
      entries.get(id).push(e.id)
    }
    visible.set(e.id,{owner:e.owner,groups,shared,domain:memory ? 'memory' : location})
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
  function includes(file,entity,kind) {
    const group = runtime.get(file), {groups,shared,domain} = visible.get(entity)
    const compatible = kind==='call' || domain===kind || kind==='path' && ['file','directory'].includes(domain)
    return compatible && (shared || !group || groups.has(undefined) || groups.has(group))
  }
  return {observe,contact,includes}
}

// Entries with the same grants can share a traversal. Different grants
// must not merge before checking a guard, even when one entry has unknown
// inputs. An owner boundary ends the implicit authority of that entry.
function openEntries(open,model,facts,sites,context,visibility) {
  const {home,symbols,byBinding,branches} = context
  const affected = new Set([...open.keys()].map(u=>u.module))
  const owners = group([...byBinding.values()].filter(e=>affected.has(e.owner)),e=>e.owner)
  if (![...owners.values()].some(rows=>rows.length>1)) return
  const outgoing = group(model.calls,e=>e.from)
  const operations = group(sites.values(),u=>u.enclosing)
  // Original input evidence also applies to a reviewed site's static
  // assumptions. Transfer itself rejects supplemental edges.
  const inputs = argumentIndex(facts,{symbols})
  function mark(u,gap,permissions) {
    const kind = open.get(gap)
    const siblings = owners.get(gap.module).filter(e=>!permissions.has(e.id) &&
      visibility.includes(gap.site.file,e.id,kind)).map(e=>e.id)
    const extra = siblings.filter(id=>!u.entities.includes(id))
    if (extra.length) u.entryScopeOnly = unique([...(u.entryScopeOnly ?? []),...extra])
    protect(u,siblings)
  }
  function trace(owner,entries) {
    const permissions = entries[0][1], visited = new Map(), queue = []
    function visit(id,values,ranges,decision,args) {
      const key = ranges || decision ? JSON.stringify([id,ranges,decision?.id]) : id
      // Parameter pairs and selector slots have disjoint keys. Bound the
      // combinations together. Overflow widens only this invocation.
      const state = args ? new Map([...(values ?? []),...argumentValues(args).map(([k,v])=>['open:'+k,v])]) : values
      const next = visitArguments(visited,key,state)
      if (next) queue.push({id,values,ranges,decision,args})
      else if (next===false && visitArguments(visited,key)) queue.push({id,ranges,decision})
    }
    for (const [entry] of entries) visit(entry)
    for (const {id,values,ranges,decision,args} of queue) {
      const accepts = site=>inDispatch(ranges,site) && admits(branches,values,id,site)
      function follow(edge,premise) {
        if (home.get(symbols.get(edge.to)?.file)===owner)
          visit(edge.to,argumentsFor(branches,edge,values),edge.dispatchRanges,premise,transfer(inputs,edge,args))
      }
      for (const e of outgoing.get(id) ?? []) if (accepts(e)) follow(e,decision)
      for (const u of operations.get(id) ?? []) {
        if (!accepts(u.site)) continue
        const flow = u.evidence.flow, slot = flow?.parameter
        const supplied = slot && args?.has(parameterKey(slot.owner,slot.index,pathParameter(flow)))
        let gap = open.has(u)
        // A withdrawn alternative can explain a static assumption on the
        // choice that closed this route. It cannot reopen the actual gap.
        const premise = decision ?? (pending(u) ? undefined : u)
        for (const e of alternatives(facts,{symbols,branches},original(u),args,values)) {
          if (gap && supplied && !e.bindingId && flow.targets.includes(e.to)) gap = false
          if (e.kind==='call') follow(e,premise)
        }
        if (gap) mark(decision ?? u,u,permissions)
      }
    }
  }
  for (const [owner,entities] of owners) {
    if (entities.length<2) continue
    const grants = new Map()
    for (const e of entities) for (const entry of e.targets) if (entry) {
      if (!grants.has(entry)) grants.set(entry,new Set())
      grants.get(entry).add(e.id)
    }
    for (const entries of group(grants,([,ids])=>JSON.stringify([...ids])).values()) trace(owner,entries)
  }
}

// A helper can supply a literal itself, even when its caller has no
// arguments. Tag all paths to such a call in both reverse relations.
function literalInputs(facts) {
  const sources = new Set()
  for (const row of facts.branches?.actuals ?? []) if (row.literal || row.literals) sources.add(row.from)
  return [...sources].map(id=>[id,parameter])
}

// Replay just the accesses that could depend on an input. The initial edge
// is hypothetical in both cases. Omitting downstream alternatives isolates
// the original confirmed access relation from subsequent candidate effects.
function replay(model,facts,{symbols,byBinding,branches},uncertainties) {
  const view = {...facts,uncertainties}
  const graph = {symbols,branches,byCaller:group(uncertainties,u=>u.enclosing),
    outgoing:group([...model.calls.map(c=>({...c,kind:'call'})),...model.accesses.map(a=>({...a,to:a.binding}))],e=>e.from)}
  const cache = new Map()
  return edge=>{
    const inputs = graph.argumentIndex ??= argumentIndex(view,graph)
    const key = JSON.stringify([edge.to,edge.dispatchRanges,valueKey(argumentsFor(branches,edge)),
      argumentValues(transfer(inputs,edge))])
    if (!cache.has(key)) {
      const {clipped,limits,hits} = walk(view,graph,[edge.to],64,'possible',edge)
      // A clipped search cannot exclude any known target.
      cache.set(key,clipped || limits.size ? null : new Set([...hits.values()]
        .map(hit=>byBinding.get(hit.edge.to)?.id).filter(Boolean)))
    }
    return cache.get(key)
  }
}

// Binding and public-entry identities are independent of the body. Narrow
// only the entities contributed by accesses along an impossible call path.
export function protectedTargets(model,facts,context,store) {
  const {byBinding,branches} = context
  if (!byBinding.size || !model.uncertainties.length) return ()=>[]
  const direct = new Map(), paths = new Map(), sensitive = new Set()
  const connect = (map,id,entity)=>{
    if (!map.has(id)) map.set(id,[])
    map.get(id).push(entity)
  }
  for (const e of byBinding.values()) {
    connect(direct,e.binding,e.id)
    for (const entry of e.targets) if (entry) connect(direct,entry,e.id)
  }
  const seeds = model.accesses.filter(a=>byBinding.has(a.binding)).map(a=>[a.from,byBinding.get(a.binding).id])
  if (seeds.length) for (const input of literalInputs(facts)) seeds.push(input)
  for (const {symbol,entity} of store.upstream(model.calls,seeds)) {
    if (entity===parameter) sensitive.add(symbol)
    else connect(paths,symbol,entity)
  }
  let confirmed
  return (u,id)=>{
    // A dispatch window is handled in the candidate pass below.
    if (u.evidence.dispatchWindows?.some(w=>w.target===id)) return []
    // The factory has not executed the body. Replay the exact suspended
    // call in the candidate pass, retaining any separate entry identity.
    if (u.evidence.flow?.activation && u.evidence.flow.targets[0]===id) return direct.get(id) ?? []
    const roots = direct.get(id) ?? [], inherited = paths.get(id)
    if (!inherited) return roots
    if (branches) {
      const edge = {...u.site,from:u.enclosing,to:id,uncertaintyId:u.id}
      if (sensitive.has(id) || branches.actuals.has(branchSite(edge))) {
        confirmed ??= replay(model,facts,context,[])
        const seen = confirmed(edge)
        if (seen) return [...roots,...inherited.filter(entity=>seen.has(entity))]
      }
    }
    return [...roots,...inherited]
  }
}

function contextual(model,facts,context) {
  const {symbols,byBinding,branches} = context
  const possible = replay(model,facts,context,model.uncertainties)
  return (u,entities)=>{
    const seen = new Set()
    for (const edge of alternatives(facts,{symbols,branches},original(u))) {
      if (edge.kind!=='call') { seen.add(byBinding.get(edge.to)?.id); continue }
      const ids = possible(edge)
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
  const {symbols,byBinding,branches} = context
  if (!byBinding.size || !model.uncertainties.length) return
  const open = new Map(), links = [], sites = new Map(), shared = new Map()
  const seeds = literalInputs(facts)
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
    for (const edge of alternatives(facts,{symbols,branches},original(u))) {
      if (edge.kind!=='call') {
        access(from,edge.to)
        continue
      }
      if (edge.activation || branches?.actuals.has(branchSite(edge))) specialized = true
      if (!edge.dispatchRanges) {
        targets.add(edge.to)
        continue
      }
      bodies ??= group([...model.calls,...model.accesses,
        ...model.uncertainties.filter(pending).map(x=>({...x.site,from:x.enclosing,to:x.id}))],e=>e.from)
      for (const step of bodies.get(edge.to) ?? []) if (inDispatch(edge.dispatchRanges,step)) {
        if (branches?.actuals.has(branchSite(step))) specialized = true
        if (step.to) targets.add(step.to)
        else access(from,step.binding)
      }
    }
    if (!targets.size && seeds.length===prior && !kind) continue
    sites.set(from,u)
    if (pending(u)) links.push({from:u.enclosing,to:from})
    if (specialized || pending(u) && u.evidence.flow?.parameter && !u.evidence.flow.truncated) seeds.push([from,parameter])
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
    const reached = new Map(), sensitive = new Set()
    let filter
    for (const {symbol,entity} of store.upstream(edges,seeds)) {
      if (visibility && entity!==parameter) visibility.observe(symbol,entity)
      if (!sites.has(symbol)) continue
      if (entity===parameter) { sensitive.add(symbol); continue }
      if (!reached.has(symbol)) reached.set(symbol,[])
      reached.get(symbol).push(entity)
    }
    for (const [id,entities] of reached) {
      const u = sites.get(id)
      const extra = entities.filter(id=>!u.entities.includes(id))
      if (!extra.length) continue
      if (sensitive.has(id)) filter ??= contextual(model,facts,context)
      protect(u,sensitive.has(id) ? filter(u,extra) : extra)
    }
  }
  if (visibility) openEntries(open,model,facts,sites,context,visibility)
}
