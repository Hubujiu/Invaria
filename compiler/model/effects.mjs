import { candidateIds, missingSource } from '../core/facts.mjs'
import { executionMatches } from '../core/approval.mjs'
import { ensure, group, siteOf, unique } from '../core/util.mjs'
import { pending } from './projection.mjs'
import { pathConclusion } from './reasoning.mjs'
import { callSite, branchSite, branchIndex, insideRange, admits, argumentsFor, branchProof, valueKey } from './branches.mjs'

const resource = s => s?.kind==='state' || s?.kind==='resource'
const keyOf = (kind,id) => kind+'\0'+id
const fileOf = id => id.split('#')[0]

function operationKey(e) {
  return JSON.stringify([e.kind,e.to,e.from,siteOf(e),e.argumentSite && siteOf(e.argumentSite),e.uncertaintyId])
}

// A global union is useful at a helper's entry. On a particular path,
// carry actual arguments only across a uniquely linked call.
// The transfer proof is emitted by the host, never an approval or a hint.
const parameterKey = (owner,index)=>JSON.stringify([owner,index])

function argumentIndex(p,g) {
  const index = new Map(), captures = new Map()
  for (const u of p.uncertainties) {
    const flow = u.evidence.flow
    if (!flow?.parameter || flow.truncated || !pending(u)) continue
    const owner = g.symbols.get(flow.parameter.owner), inner = g.symbols.get(u.enclosing)
    // A directly called nested function can use a lexical parameter from
    // this invocation of its parent. Escaping the closure loses that link.
    if (inner && owner && inner.id!==owner.id && owner.file===inner.file &&
        inner.line>=owner.line && inner.end<=owner.end) {
      if (!captures.has(inner.id)) captures.set(inner.id,new Map())
      captures.get(inner.id).set(parameterKey(owner.id,flow.parameter.index),owner.id)
    }
    for (const step of flow.steps) {
      const at = callSite(step)
      if (!index.has(at)) index.set(at,new Map())
      const slots = index.get(at), key = parameterKey(step.to,step.formalIndex ?? step.index)
      if (!slots.has(key)) slots.set(key,new Map())
      slots.get(key).set(JSON.stringify([step.source,step.sourceIndex,step.resourceKind,step.pathOnly]),step)
    }
  }
  return {index,captures}
}

function transfer({index,captures},edge,caller) {
  if (edge.uncertaintyId || !index.size) return
  const slots = index.get(callSite(edge))
  const lexical = caller && captures.get(edge.to)
  if (!slots && !lexical) return
  const args = new Map()
  if (lexical) for (const [key,owner] of lexical)
    if (owner===edge.from && caller.has(key)) args.set(key,caller.get(key))
  for (const [slot,values] of slots ?? []) {
    const ids = new Set()
    for (const step of values.values()) {
      const key = parameterKey(step.source,step.sourceIndex)
      if (step.sourceIndex===undefined) ids.add(JSON.stringify([step.source,step.resourceKind,step.pathOnly]))
      else if (caller?.has(key)) for (const stored of caller.get(key)) {
        const [id,domain,pathOnly] = JSON.parse(stored)
        const kind = domain==='directory' ? domain : step.resourceKind ?? domain
        ids.add(JSON.stringify([id,kind,pathOnly || step.pathOnly || null]))
      }
      // A forwarded argument of unknown origin cannot exclude another
      // alternative on this invocation.
      else { ids.clear(); break }
    }
    if (ids.size) args.set(slot,ids)
  }
  if (args.size) return args
}

// A symbol hint, escaped callback or ordinary reference is not an invocation.
// A speculative step is only available at an operation with a compatible
// effect, or as an explicit *partial* proposal at that operation.
function* alternatives(p,g,u,args) {
  const {kind,effectBound} = u.subject
  if (!pending(u) || u.kind==='conditional-inactive' || effectBound==='may-escape' ||
      !['call','access','resource'].includes(kind)) return
  const partial = u.status==='partial' && u.resolution
  const meta = {...siteOf(u.site),from:u.enclosing,uncertaintyId:u.id,provenance:'candidate',status:u.status,plugin:u.plugin,
    ...(u.evidence.argumentSite && {argumentSite:u.evidence.argumentSite}),
    ...(u.evidence.flow?.consumption && {consumption:u.evidence.flow.consumption})}
  if (partial) {
    const source = {...meta,bindingId:partial.business.id,actor:partial.provenance.actor}
    for (const e of partial.supplementalFacts.calls ?? []) {
      const dispatchRanges = u.evidence.dispatchWindows?.find(w=>w.target===e.to)?.ranges
      yield {...source,kind:'call',to:e.to,...(dispatchRanges && {dispatchRanges})}
    }
    for (const e of partial.supplementalFacts.accesses ?? []) yield {...source,kind:e.kind,to:e.binding}
  }
  // A partial read must not become a possible write by borrowing the upper
  // bound from the original operation. Revisit only independent candidates.
  let flow = u.evidence.flow
  const allowed = flow?.parameter && args?.get(parameterKey(flow.parameter.owner,flow.parameter.index))
  if (allowed) {
    // The same declaration can name the file itself in one invocation
    // and the base directory of a derived path in another.
    const values = Array.from(allowed,v=>JSON.parse(v))
    const matches = id=>{
      const {location} = g.symbols.get(id) ?? {}
      return values.some(([source,kind,pathOnly])=>{
        if (source!==(location?.via ?? id)) return false
        if (!flow.resourceKind) return !pathOnly
        const directory = [flow.resourceKind,flow.parameter.resourceKind,kind].includes('directory')
        if (directory && pathOnly) return false
        return (location?.kind ?? 'file')===(directory ? 'directory' : 'file')
      })
    }
    flow = {...flow,targets:flow.targets.filter(matches),effects:flow.effects?.filter(e=>matches(e.target))}
  }
  if (kind==='call' && flow?.role==='receiver') for (const {kind,target,method} of flow.effects ?? []) {
    if (resource(g.symbols.get(target))) yield {...meta,kind,to:target,method}
  }
  // A collection lookup can yield a callable. Keep the original access
  // bound for review and expose an independent hypothetical invocation.
  // A registered value alone never enters this branch.
  if (kind!=='call' && flow?.role==='invoke') for (const to of flow.targets) {
    const s = g.symbols.get(to)
    if (s?.kind==='function' && executionMatches(s,flow)) yield {...meta,kind:'call',to}
  }
  let evidence = {...u.evidence,flow:flow?.role===(kind==='call'?'invoke':'receiver') ? flow : undefined}
  if (missingSource(u)) evidence = {...evidence,candidates:[],setDigest:undefined}
  for (const to of candidateIds(p,{...u,evidence,businessTargets:undefined})) {
    const target = g.symbols.get(to)
    if (kind==='call' && ['may-call','unknown-effect'].includes(effectBound) && target?.kind==='function' &&
        executionMatches(target,flow)) {
      const dispatchRanges = evidence.dispatchWindows?.find(w=>w.target===to)?.ranges
      yield {...meta,kind:'call',to,...(dispatchRanges && {dispatchRanges})}
    }
    if (kind!=='call' && ['may-read','may-write'].includes(effectBound) && resource(target))
      yield {...meta,kind:effectBound.slice(4),to}
  }
}

// A witnessed dispatch range restricts only the first hop in the receiver.
// Once that hop calls another function it can reach the whole callee.
function inDispatch(ranges,site) {
  return !ranges || ranges.some(r=>insideRange(r,site))
}

// Returned values can be ignored. An explicit consumption scenario walks
// only forwarding sites until a body is reached. Never run a producer's
// other statements again, or borrow an invocation from another expression.
function returnedSteps(p,g,node,visit) {
  const rows = g.returned?.get(node.id)
  if (!rows) return 0
  let missing = 0, calls
  for (const row of rows) {
    if (!inDispatch(node.via?.dispatchRanges,row) || !admits(g.branches,node.values,node.id,row)) continue
    if (row.consumption==='forward') {
      if (!calls) {
        calls = new Map()
        const add = e=>{
          if (e.kind!=='call') return
          const key = callSite(e)
          if (!calls.has(key)) calls.set(key,e)
          if (e.uncertaintyId) calls.set(key+e.uncertaintyId,e)
        }
        for (const e of g.outgoing.get(node.id) ?? []) add(e)
        for (const u of g.byCaller.get(node.id) ?? [])
          for (const e of alternatives(p,g,u,node.args)) add(e)
      }
      const witness = calls.get(callSite(row)+(row.uncertaintyId ?? ''))
      if (witness) visit({...witness,consumption:'forward'},true,true)
      else missing++
      continue
    }
    if (row.consumption==='await') {
      g.awaitable ??= new Set((p.references ?? []).filter(r=>r.context==='deferred').map(callSite))
      if (!g.awaitable.has(callSite(row))) { missing++; continue }
    }
    visit({...row,kind:'consume',provenance:'conditional'},true)
  }
  return missing
}

// Keep only a predecessor per reached function and a first witness per
// (operation, resource) pair. A speculative search has a second visited set:
// arriving via a confirmed path must not consume a candidate path, or vice versa.
function walk(p,g,roots,depth,mode,entry,groupBy) {
  const reached = new Map(), tentative = new Set(), hits = new Map(), limits = new Map()
  const branches = g.branches ??= branchIndex(p.branches)
  const variants = new Map(), broad = new Set(roots)
  let clipped = false
  const speculative = mode==='possible' || mode==='deferred'
  const inputs = speculative && (g.argumentIndex ??= argumentIndex(p,g))
  let unmatched = 0
  // Collapse equal sets, including on cycles. A bounded candidate traversal
  // never determines completeness or changes a confirmed/negative answer.
  const contexts = new Map()
  const queue = roots.map(id=>({id,distance:0,possible:!!entry,via:entry,returning:mode==='deferred',
    values:entry && argumentsFor(branches,entry)}))
  for (const root of queue) reached.set(root.id,root)
  for (const node of queue) {
    const ranges = node.via?.dispatchRanges
    function visit(edge,possible,returning=false) {
      if (edge.kind==='reference' || mode==='static' && edge.uncertaintyId) return
      const call = edge.kind==='call' || edge.kind==='consume'
      const args = call && inputs && transfer(inputs,edge,node.args)
      const values = call && argumentsFor(branches,edge,node.values)
      let states,signature
      if (values || args || edge.dispatchRanges || returning) {
        const key = keyOf(returning ? 'return' : possible,edge.to)
        if (!contexts.has(key)) contexts.set(key,new Set())
        states = contexts.get(key)
        signature = JSON.stringify([valueKey(values),edge.dispatchRanges,
          args && [...args.keys()].sort().map(i=>[i,[...args.get(i)].sort()])])
        if (states.has(signature)) return
        if (states.size>=64) {
          clipped = true
          if (!speculative) limits.set(node.id,{...node,contextLimit:true})
          return
        }
      } else if (call && (possible ? tentative : broad).has(edge.to)) return
      if (node.distance>=depth) {
        // A confirmed call can still lead to an unseen candidate downstream.
        if (call || possible || mode!=='possible') limits.set(node.id,node)
        return
      }
      edge = branchProof(branches,node,edge)
      if (call) {
        const next = {id:edge.to,prior:node,via:edge,distance:node.distance+1,possible,args,returning,values}
        if (states) states.add(signature)
        else if (possible) tentative.add(edge.to)
        else broad.add(edge.to)
        if (!possible) {
          if (!reached.has(edge.to)) reached.set(edge.to,next)
          else if (branches) {
            if (!variants.has(edge.to)) variants.set(edge.to,[reached.get(edge.to)])
            variants.get(edge.to).push(next)
          }
        }
        queue.push(next)
      } else if (possible===speculative) {
        const key = groupBy==='operation' ? operationKey(edge) : keyOf(edge.kind,edge.to)
        if (!hits.has(key)) hits.set(key,{node,edge,key})
      }
    }
    if (node.returning) {
      unmatched += returnedSteps(p,g,node,visit)
      continue
    }
    for (const e of g.outgoing.get(node.id) ?? [])
      if (inDispatch(ranges,e) && admits(branches,node.values,node.id,e)) visit(e,node.possible)
    if (speculative) for (const u of g.byCaller.get(node.id) ?? []) {
      if (!inDispatch(ranges,u.site) || !admits(branches,node.values,node.id,u.site)) continue
      if (pending(u) && u.evidence.flow?.truncated && !u.evidence.flow.previewOnly) clipped = true
      for (const e of alternatives(p,g,u,node.args)) visit(e,true)
    }
  }
  function at(id,site) {
    const node = reached.get(id)
    if (node && admits(branches,node.values,id,site)) return node
    return variants.get(id)?.find(n=>admits(branches,n.values,id,site))
  }
  // An entry violation can belong to another invocation of a shared
  // helper. Follow its entire recorded path with this caller's arguments.
  function permits(path) {
    const first = path[0].from
    const source = reached.get(first)
    if (!source) return false
    for (const n of variants.get(first) ?? [source]) {
      if (n.distance+path.length>depth) continue
      let values = n.values, compatible = true
      for (const e of path) {
        if (!admits(branches,values,e.from,e)) { compatible = false; break }
        values = argumentsFor(branches,e,values)
      }
      if (compatible) return true
    }
    return false
  }
  return {reached,hits,limits,clipped,unmatched,at,permits}
}

// Relate findings to their exact reachable write, including violations that
// did not happen to be on the shortest path. Multiple resources can share a
// call site. The entity and reviewed edge must agree as well as the location.
function ownership(p,confirmed,depth) {
  const invalid = new Set(p.diagnostics.filter(d=>d.rule==='BINDING').map(d=>d.entity))
  const byId = new Map(p.entities.filter(e=>!invalid.has(e.id)).map(e=>[e.id,e]))
  const entities = new Map()
  for (const [binding,list] of group(byId.values(),e=>e.binding)) {
    if (list.length===1) entities.set(binding,list[0])
  }
  const diagnostics = new Map()
  const at = (site,binding)=>JSON.stringify([site.file,site.line,site.column,binding,site.uncertaintyId])
  let writes
  for (const d of p.diagnostics) {
    const binding = byId.get(d.entity)?.binding
    if (!binding) continue
    if (d.rule==='OWNER_WRITE') {
      writes ??= new Set(p.accesses.filter(a=>a.kind==='write' && confirmed.at(a.from,a)?.distance<depth)
        .map(a=>at(a,a.binding)))
      if (!writes.has(at(d,binding))) continue
    } else if (d.rule==='ENTRY_SCOPE') {
      const applies = path=>confirmed.permits([...path.calls.map(i=>p.calls[i]),p.accesses[path.write]])
      if (!applies(d.path) && !(d.shorterPath && applies(d.shorterPath))) continue
    } else continue
    if (!diagnostics.has(binding)) diagnostics.set(binding,[])
    diagnostics.get(binding).push(d)
  }
  return {entities,diagnostics}
}

function collect(p,g,start,depth,groupBy) {
  const roots = [start]
  if (!start.includes('#')) {
    roots[0] = start+'#<module>'
    for (const s of p.symbols) if (s.file===start && s.kind==='function') roots.push(s.id)
  }
  const confirmed = walk(p,g,roots,depth,'confirmed',undefined,groupBy)
  const {reached,limits} = confirmed
  const frontiers = [], assumptions = []
  // A caller may discard a lazy value. Only a returned value at a query
  // root exposes its consumption boundary. No path to the body is presumed.
  if (p.deferredResults) {
    g.returned ??= group(p.deferredResults,e=>e.from)
    for (const root of roots) for (const edge of g.returned.get(root) ?? [])
      frontiers.push({node:reached.get(root),gap:{kind:'deferred-result',...edge}})
  }
  for (const u of p.uncertainties) {
    const node = confirmed.at(u.enclosing,u.site)
    if (node) (pending(u)?frontiers:assumptions).push({node,u})
  }
  const errors = group(p.diagnostics.filter(d=>d.rule==='PARSE_ERROR'),d=>d.file)
  for (const node of reached.values()) {
    if (!errors.size) break
    const file = fileOf(node.id)
    for (const d of errors.get(file) ?? []) frontiers.push({node,gap:{id:d.id,kind:'parse-error',...siteOf(d)}})
    errors.delete(file)
  }
  for (const node of limits.values()) frontiers.push({node,gap:{kind:node.contextLimit?'context-limit':'depth-limit',from:node.id}})
  // The shortest effective path may use a reviewed shortcut. A second BFS
  // preserves a longer, purely static proof inside the same depth budget.
  const direct = assumptions.some(({u})=>u.status==='resolved') ? walk(p,g,roots,depth,'static',undefined,groupBy) : confirmed
  return {start,roots,depth,groupBy,confirmed,direct,frontiers,assumptions,...ownership(p,confirmed,depth)}
}

function pathTo(node,step) {
  const path = []
  for (;node?.via;node=node.prior) path.push(step(node.via))
  return path.reverse()
}

function boundary(p,{node,gap,u},step) {
  const path = pathTo(node,step)
  if (gap) return {...gap,path}
  const {id,status,action,scope,kind,subject,resolution} = u
  const candidates = pending(u) && candidateIds(p,u)
  return {id,status,action,scope,kind,...siteOf(u.site),from:u.enclosing,effectBound:subject.effectBound,path,
    ...(u.evidence.argumentSite && {argumentSite:u.evidence.argumentSite}),
    ...(candidates && {candidateCount:candidates.length,candidates:candidates.slice(0,4),
      candidateSetClosed:u.evidence.candidateSetClosed}),
    ...(u.evidence.flow && {flowRole:u.evidence.flow.role,flowTruncated:!!u.evidence.flow.truncated,
      ...(u.evidence.flow.consumption && {consumption:u.evidence.flow.consumption}),
      ...(u.evidence.flow.previewOnly && {previewOnly:true})}),
    ...(resolution?.business && {bindingId:resolution.business.id}),
    ...(resolution?.business?.analysis && {proposedBy:'ai'}),
    ...(resolution?.provenance && {actor:resolution.provenance.actor}),
    ...(resolution?.staleReason && {staleReason:resolution.staleReason})}
}

function effect(index,hit,possible,step) {
  const {edge:{to:binding,kind},key} = hit
  const entity = index.entities.get(binding)
  const {node,edge} = possible ? hit : index.direct.hits.get(key) ?? hit
  const path = [...pathTo(node,step),step(edge)]
  const body = {binding,kind,...(entity && {entity:entity.id,owner:entity.owner}),path}
  if (possible) return {...body,truth:'unknown',staticTruth:'unknown',
    hypotheses:unique(path.filter(e=>e.provenance==='candidate').map(e=>e.uncertaintyId)),
    assumptions:unique(path.filter(e=>e.provenance!=='candidate' && e.uncertaintyId).map(e=>e.uncertaintyId))}
  const diagnostics = kind==='write' && index.diagnostics.get(binding)
  if (diagnostics) {
    body.diagnosticCount = diagnostics.length
    body.diagnostics = diagnostics.slice(0,4).map(({id,rule,action})=>({id,rule,action}))
  }
  if (hit.node.distance<node.distance) body.shorterPath = [...pathTo(hit.node,step),step(hit.edge)]
  return {...body,...pathConclusion(path,[])}
}

export function effectQuery(p,g,args,page,brief) {
  const {depth=64,view='confirmed',kind,groupBy='resource'} = args
  g.files ??= new Set(p.files.map(f=>f.file))
  const file = g.files.has(args.start) || args.start.endsWith('#<module>') && g.files.has(fileOf(args.start))
  const start = file ? args.start : g.target(args.start)
  ensure(file || g.symbols.get(start)?.kind==='function',
    'UNKNOWN_TARGET','Expected a function, file or module initializer: '+args.start)
  const binding = args.binding && g.target(args.binding)
  ensure(!args.binding || resource(g.symbols.get(binding)) &&
    !p.diagnostics.some(d=>d.rule==='BINDING' && d.entity===args.binding),
    'UNKNOWN_TARGET','Expected a resource or unambiguous entity: '+args.binding)
  // Like refs, keep only one query in the hot projection, materializing full
  // witness chains for the current page. Never persist hypothetical edges.
  if (g.effects?.start!==start || g.effects.depth!==depth || g.effects.groupBy!==groupBy)
    g.effects = collect(p,g,start,depth,groupBy)
  const index = g.effects
  const {confirmed,direct,frontiers,assumptions} = index
  function matching(results) {
    return [...results.hits.values()].filter(({edge})=>(!kind || edge.kind===kind) && (!binding || edge.to===binding))
  }
  if (!index.selection || kind!==index.selection.kind || binding!==index.selection.binding) {
    const found = matching(confirmed)
    index.selection = {kind,binding,found,staticCount:found.filter(hit=>direct.hits.has(hit.key)).length}
  }
  const selection = index.selection
  const counts = {confirmed:selection.found.length,static:selection.staticCount,
    frontiers:frontiers.length,assumptions:assumptions.length}
  let rows = selection.found
  const speculative = view==='possible' || view==='deferred'
  if (speculative) {
    g.byCaller ??= group(p.uncertainties,u=>u.enclosing)
    index[view] ??= walk(p,g,index.roots,depth,view,undefined,groupBy)
    rows = selection[view] ??= matching(index[view])
    counts[view] = rows.length
    if (view==='deferred') counts.unmatchedReturns = index.deferred.unmatched
  } else if (view!=='confirmed') rows = index[view]
  const result = page(rows,args)
  const step = e=>({...brief(e),...(e.plugin && {plugin:e.plugin}),...(e.method && {method:e.method}),
    ...(e.conditions && {conditions:e.conditions}),
    ...(e.dispatchRanges && {dispatchRanges:e.dispatchRanges}),
    ...(e.consumption && {consumption:e.consumption}),...(e.argumentSite && {argumentSite:e.argumentSite}),
    ...(e.provenance==='candidate' && {status:e.status,...(e.actor && {actor:e.actor})})})
  result.items = result.items.map(row=>{
    if (!row.edge) return boundary(p,row,step)
    const hit = effect(index,row,speculative,step)
    if (view==='deferred') hit.consumption = hit.path.find(e=>e.kind==='consume').consumption
    const {location,slot} = g.symbols.get(hit.binding) ?? {}
    return {...hit,...(location && {location}),...(slot && {slot})}
  })
  // Existence of a matching confirmed access and completeness of the set are
  // independent propositions, both invariant under pagination or view changes.
  const complete = !frontiers.length
  const staticComplete = complete && !assumptions.length
  return {start,view,...(args.groupBy && {groupBy}),...(binding && {binding}),...(kind && {kind}),counts,complete,staticComplete,
    truncated:!!confirmed.limits.size,...(speculative && {[view+'Truncated']:index[view].clipped || !!index[view].limits.size}),
    truth:counts.confirmed ? 'true' : complete ? 'false':'unknown',
    staticTruth:counts.static ? 'true' : staticComplete ? 'false':'unknown',...result}
}

// The offline map embeds these same functions, without serializing a graph
// or a list of paths per entry into each projection.
export const effectKernel = {resource,keyOf,fileOf,operationKey,missingSource,callSite,branchSite,branchIndex,insideRange,admits,argumentsFor,branchProof,valueKey,
  parameterKey,argumentIndex,transfer,executionMatches,alternatives,inDispatch,returnedSteps,walk,
  ownership,collect,pathTo,boundary,effect,effectQuery}
