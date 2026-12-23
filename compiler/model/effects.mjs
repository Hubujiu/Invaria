import { candidateIds, missingSource, operationTargets } from '../core/facts.mjs'
import { executionMatches, callableTarget, isOperation, relationEvidence, storageUse } from '../core/relations.mjs'
import { activationEvidence } from '../core/activation.mjs'
import { literalMatch } from '../core/branches.mjs'
import { ensure, group, siteOf, unique } from '../core/util.mjs'
import { pending } from './projection.mjs'
import { parameterKey, pathParameter, argumentIndex, transfer, argumentValues, argumentOrigins, matchesArgument } from './arguments.mjs'
import { composePath, losesRoot, operandEvidence } from '../core/path-origin.mjs'
import { pathConclusion } from './reasoning.mjs'
import { excludedFrontiers, exclusionKernel } from './exclusions.mjs'
import { callSite, branchSite, branchIndex, insideRange, coversGuard, admits, argumentsFor, selectors, branchProof, valueKey } from './branches.mjs'

const resource = s => s?.kind==='state' || s?.kind==='resource'
const keyOf = (kind,id) => kind+'\0'+id
const fileOf = id => id.split('#')[0]

function operationKey(e) {
  return JSON.stringify([e.kind,e.to,e.from,siteOf(e),e.argumentSite && siteOf(e.argumentSite),e.uncertaintyId])
}

// A symbol hint, escaped callback or ordinary reference is not an invocation.
// A speculative step is only available at an operation with a compatible
// effect, or as an explicit *partial* proposal at that operation.
function* alternatives(p,g,u,args,values) {
  for (const candidate of operationCandidates(p,g,u,args)) {
    const proof = relationEvidence(u,candidate.kind,candidate.to,g.symbols.get(candidate.to))
    if (!proof) continue
    const origin = proof.kind==='call' && activationEvidence(u,proof.to)
    const edge = {...candidate,...proof,...origin}
    if (admits(g.branches,values,u.enclosing,edge)) yield edge
  }
}

function* operationCandidates(p,g,u,args) {
  const {kind,effectBound} = u.subject
  if (!pending(u) || !isOperation(u)) return
  const partial = u.status==='partial' && u.resolution
  const matches = id=>matchesArgument(u.evidence.flow,args,g.symbols,id)
  const operand = id=>operandEvidence(u.evidence.flow,id,argumentOrigins(u.evidence.flow,args,g.symbols,id))
  const meta = {...siteOf(u.site),from:u.enclosing,uncertaintyId:u.id,provenance:'candidate',status:u.status,plugin:u.plugin,
    ...(u.evidence.flow?.contract && {contract:u.evidence.flow.contract}),
    ...(u.evidence.implicit && {implicit:u.evidence.implicit}),
    ...(u.evidence.argumentSite && {argumentSite:u.evidence.argumentSite}),
    ...(u.evidence.flow?.consumption && {consumption:u.evidence.flow.consumption})}
  if (partial) {
    const source = {...meta,bindingId:partial.business.id,actor:partial.provenance.actor}
    for (const e of partial.supplementalFacts.calls ?? [])
      if (matches(e.to)) yield {...source,kind:'call',to:e.to}
    for (const e of partial.supplementalFacts.accesses ?? [])
      if (matches(e.binding)) yield {...source,kind:e.kind,to:e.binding,...operand(e.binding)}
  }
  // A partial read must not become a possible write by borrowing the upper
  // bound from the original operation. Revisit only independent candidates.
  // Narrow the value flow before merging independent symbol evidence.
  let flow = u.evidence.flow
  if (flow?.parameter && args) flow = {...flow,targets:flow.targets.filter(matches),
    effects:flow.effects?.filter(e=>matches(e.target))}
  if (kind==='call' && flow?.role==='receiver') for (const {kind,target,method,result} of flow.effects ?? []) {
    if (resource(g.symbols.get(target))) yield {...meta,kind,to:target,method,
      ...(result && {implicit:'result-value',contract:{basis:'protocol',role:'receiver',result,method}})}
  }
  // A collection lookup can yield a callable. Keep the original access
  // bound for review and expose an independent hypothetical invocation.
  // A registered value alone never enters this branch.
  if (kind!=='call' && flow?.role==='invoke') for (const to of flow.targets)
    yield {...meta,kind:'call',to}
  const role = kind==='call'?'invoke':'receiver'
  const targets = new Set(operationTargets(p,u))
  if (flow?.role===role) {
    for (const id of flow.targets) targets.add(id)
    // An independent definition can corroborate a supplied target even
    // when narrowing to one path. It cannot create an invocation by itself.
    for (const hint of u.evidence.symbolHints ?? [])
      if (u.evidence.flow.targets.includes(hint.symbolId)) targets.add(hint.symbolId)
  }
  if (effectBound==='may-write') for (const use of u.storageUses ?? [])
    if (storageUse(u,use,g.symbols)) targets.add(use.storage)
  for (const to of targets) {
    if (kind==='call' && ['may-call','unknown-effect'].includes(effectBound)) yield {...meta,kind:'call',to}
    if (kind!=='call' && ['may-read','may-write'].includes(effectBound))
      yield {...meta,kind:effectBound.slice(4),to,...operand(to)}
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
          for (const e of alternatives(p,g,u,node.args,node.values)) add(e)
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
  const branches = g.branches ??= branchIndex(p.branches,p,g.symbols)
  const variants = new Map(), broad = new Set(roots)
  let clipped = false
  const speculative = mode==='possible' || mode==='deferred'
  const inputs = speculative && (g.argumentIndex ??= argumentIndex(p,g))
  let unmatched = 0
  // Collapse equal sets, including on cycles. A bounded candidate traversal
  // never determines completeness or changes a confirmed/negative answer.
  const contexts = new Map()
  const queue = roots.map(id=>({id,distance:0,possible:!!entry,via:entry,returning:mode==='deferred',
    args:entry && inputs && transfer(inputs,entry),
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
        signature = JSON.stringify([valueKey(values),edge.dispatchRanges,argumentValues(args)])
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
        // Keep a single shortest witness, but don't let its lexical scope
        // hide distinct uses of the same logical root on other paths.
        if (edge.operand) {
          const scopes = hits.get(key).operands ??= new Map()
          for (const pathRelation of edge.pathRelations ?? [undefined]) {
            const item = {...edge.operand,...(pathRelation && {pathRelation})}
            scopes.set(JSON.stringify([item.object,item.action,item.role,pathRelation]),item)
          }
        }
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
      for (const e of alternatives(p,g,u,node.args,node.values)) visit(e,true)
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
  const coverage = u.evidence.flow ?? u.evidence
  return {id,status,action,scope,kind,...siteOf(u.site),from:u.enclosing,effectBound:subject.effectBound,path,
    ...(u.evidence.dispatchBlocked && {dispatchBlocked:true}),
    ...(u.localReview && {localReview:u.localReview}),
    ...(coverage.callback && {callback:coverage.callback}),
    ...(coverage.contract && {contract:coverage.contract}),
    ...(coverage.operand && {operand:coverage.operand}),
    ...(coverage.pathReview && {pathReview:coverage.pathReview}),
    ...(coverage.pathUses && {pathUseCount:coverage.pathUseCount,pathUses:coverage.pathUses}),
    ...(coverage.paths && {paths:coverage.paths}),...(coverage.pathRelation && {pathRelation:coverage.pathRelation}),
    ...(coverage.inputGapCount && {inputGapCount:coverage.inputGapCount,inputGaps:coverage.inputGaps}),
    ...(coverage.unboundInputs && {unboundInputs:true}),
    ...(u.evidence.implicit && {implicit:u.evidence.implicit}),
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
  if (hit.operands) body.operands = [...hit.operands.keys()].sort().map(key=>hit.operands.get(key))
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
    index.selection = {kind,binding,found,staticCount:found.filter(hit=>direct.hits.has(hit.key)).length,
      excluded:excludedFrontiers(frontiers,g.symbols,binding,kind)}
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
    ...(e.contract && {contract:e.contract}),
    ...(e.implicit && {implicit:e.implicit}),
    ...(e.conditions && {conditions:e.conditions}),
    ...(e.activation && {activation:e.activation}),
    ...(e.dispatchRanges && {dispatchRanges:e.dispatchRanges}),
    ...(e.consumption && {consumption:e.consumption}),...(e.argumentSite && {argumentSite:e.argumentSite}),
    ...(e.provenance==='candidate' && {status:e.status,...(e.actor && {actor:e.actor})})})
  result.items = result.items.map(row=>{
    if (!row.edge) {
      const exclusion=selection.excluded?.rows.get(row)
      return {...boundary(p,row,step),...(exclusion && {exclusion})}
    }
    const hit = effect(index,row,speculative,step)
    if (view==='deferred') hit.consumption = hit.path.find(e=>e.kind==='consume').consumption
    const {location,slot} = g.symbols.get(hit.binding) ?? {}
    return {...hit,...(location && {location}),...(slot && {slot})}
  })
  // Keep the full list of frontiers, including the proof for each one
  // discharged by a two-part filter. A single failed proof keeps this
  // question open, independent of the page or the requested view.
  const complete = !frontiers.length || selection.excluded?.rows.size===frontiers.length
  const staticComplete = complete && !assumptions.length
  return {start,view,...(args.groupBy && {groupBy}),...(binding && {binding}),...(kind && {kind}),counts,complete,staticComplete,
    ...(selection.excluded && {exclusions:selection.excluded.summary}),
    truncated:!!confirmed.limits.size,...(speculative && {[view+'Truncated']:index[view].clipped || !!index[view].limits.size}),
    truth:counts.confirmed ? 'true' : complete ? 'false':'unknown',
    staticTruth:counts.static ? 'true' : staticComplete ? 'false':'unknown',...result}
}

// The offline map embeds these same functions, without serializing a graph
// or a list of paths per entry into each projection.
export const effectKernel = {resource,keyOf,fileOf,operationKey,missingSource,operationTargets,storageUse,callableTarget,isOperation,relationEvidence,callSite,branchSite,branchIndex,insideRange,coversGuard,admits,argumentsFor,branchProof,valueKey,
  selectors,literalMatch,composePath,losesRoot,operandEvidence,argumentOrigins,matchesArgument,activationEvidence,operationCandidates,
  parameterKey,pathParameter,argumentIndex,transfer,argumentValues,executionMatches,alternatives,inDispatch,returnedSteps,walk,
  ...exclusionKernel,ownership,collect,pathTo,boundary,effect,effectQuery}
