import { pending } from '../core/approval.mjs'
import { composePath, losesRoot } from '../core/path-origin.mjs'

// An input is tied to the exact target and operation, including the
// identity of a hypothetical or reviewed call.
export function callSite(s) {
  return JSON.stringify([s.file,s.from,s.to,s.line,s.column,s.end ?? s.line])
}

export function branchSite(s) {
  return callSite(s)+(s.uncertaintyId ?? '')
}

// A global union is useful at a helper's entry. On a particular path,
// keep static links separate from precisely identified hypothetical calls.
// The transfer proof is emitted by the host, never an approval or a hint.
export const parameterKey = (owner,index,protocol)=>JSON.stringify(protocol ? [owner,index,protocol] : [owner,index])

export function argumentIndex(p,g,selected=pending) {
  const index = new Map(), captures = new Map()
  const dispatch = new Map(), suspended = new Set()
  for (const u of p.uncertainties) {
    const flow = u.evidence.flow
    if (!['language','framework'].includes(u.layer) || u.kind==='conditional-inactive' || u.subject.kind!=='call' ||
        !['may-call','unknown-effect'].includes(u.subject.effectBound) ||
        !flow?.declared || flow.role!=='invoke' || flow.truncated || flow.targets.length!==1) continue
    if (flow.consumption) {
      for (const step of flow.activation ?? []) if (step.conditional) suspended.add(callSite(step))
      continue
    }
    const at = callSite({...u.site,from:u.enclosing,to:flow.targets[0]})
    dispatch.set(at,dispatch.has(at) ? null : u.id)
  }
  for (const u of p.uncertainties) {
    const flow = u.evidence.flow
    if (!flow?.parameter || flow.truncated || !selected(u)) continue
    const owner = g.symbols.get(flow.parameter.owner), inner = g.symbols.get(u.enclosing)
    // A directly called nested function can use a lexical parameter from
    // this invocation of its parent. Escaping the closure loses that link.
    if (inner && owner && inner.id!==owner.id && owner.file===inner.file &&
        inner.line>=owner.line && inner.end<=owner.end) {
      if (!captures.has(inner.id)) captures.set(inner.id,new Map())
      captures.get(inner.id).set(parameterKey(owner.id,flow.parameter.index,flow.consumption),owner.id)
    }
    for (const step of flow.steps) {
      // The return of a factory was substituted into this operand already.
      // Its call must never bind a parameter of the consuming operation.
      if (step.viaResult || step.index===undefined || !step.to) continue
      const keyOfCall = callSite(step)
      const id = step.conditional && dispatch.get(keyOfCall)
      if (step.conditional && !id && !(suspended.has(keyOfCall) && !dispatch.has(keyOfCall))) continue
      const at = id ? branchSite({...step,uncertaintyId:id}) : keyOfCall
      if (!index.has(at)) index.set(at,new Map())
      const slots = index.get(at), key = parameterKey(step.to,step.formalIndex ?? step.index,flow.consumption)
      if (!slots.has(key)) slots.set(key,new Map())
      slots.get(key).set(JSON.stringify([step.source,step.sourceIndex,step.resourceKind,step.pathOnly,step.pathRelation]),step)
    }
  }
  // A closure may be reached through another local function. Work back
  // from the proven capture, retaining only exact, static calls inside its
  // owner. Crossing that owner again starts a different invocation.
  const relays = new Map()
  if (captures.size) {
    const callers = new Map(), last = new Map()
    for (const edge of p.calls ?? []) {
      if (edge.provenance!=='static' || edge.uncertaintyId || edge.activation) continue
      if (!callers.has(edge.to)) callers.set(edge.to,[])
      callers.get(edge.to).push(edge)
      if (edge.line===g.symbols.get(edge.from)?.end)
        last.set(edge.from,Math.max(last.get(edge.from) ?? 0,edge.column))
    }
    for (const [target,keys] of captures) for (const [key,id] of keys) {
      const owner = g.symbols.get(id), inner = g.symbols.get(target)
      // Symbols have no end column. On the final line require a known
      // point of the owner at or after the local declaration.
      const column = Math.max(last.get(id) ?? 0,inner.line===owner.end ? inner.column : 0)
      const work = new Set([target]), sites = []
      let budget = 64, linked = false
      search: for (const callee of work) for (const edge of callers.get(callee) ?? []) {
        if (--budget<0) break search
        const s = g.symbols.get(edge.from)
        if (edge.file!==owner.file || !s || s.file!==owner.file || s.kind!=='function') continue
        if (s.id===id) linked = true
        else {
          if (s.execution || s.end>owner.end || s.line<owner.line ||
              s.line===owner.line && s.column<=owner.column ||
              s.line===owner.end && s.column>column) continue
          work.add(s.id)
        }
        sites.push(callSite(edge))
      }
      if (!linked || budget<0) continue
      for (const site of sites) {
        if (!relays.has(site)) relays.set(site,new Set())
        relays.get(site).add(key)
      }
    }
  }
  return {index,captures,relays}
}

// A partial suggestion may also refer to a target that the language did
// not identify. Constrain only the original, independently bound targets.
export function argumentOrigins(flow,args,symbols,id) {
  if (!flow?.parameter || !args || !flow.targets.includes(id)) return
  const allowed = args.get(parameterKey(flow.parameter.owner,flow.parameter.index,flow.consumption))
  if (!allowed) return
  const {location} = symbols.get(id) ?? {}
  const relations = new Set()
  for (const encoded of allowed) {
    const [source,kind,pathOnly,inner] = JSON.parse(encoded)
    if (source!==(location?.via ?? id)) continue
    if (!flow.resourceKind) {
      if (!pathOnly) relations.add('self')
      continue
    }
    const directory = [flow.resourceKind,flow.parameter.resourceKind,kind].includes('directory')
    if (directory && pathOnly) continue
    const relation = composePath(flow.pathRelation,inner) ?? 'self'
    if (!losesRoot(relation) && (location?.kind ?? 'file')===(directory ? 'directory' : 'file'))
      relations.add(relation)
  }
  return [...relations].sort()
}

export function matchesArgument(flow,args,symbols,id) {
  // An unconstrained invocation preserves the union. A witnessed argument
  // with no matching origin excludes this particular target.
  return argumentOrigins(flow,args,symbols,id)?.length!==0
}

export function transfer(inputs,edge,caller) {
  const {index,captures,relays} = inputs
  if (!index.size) return
  // Only the host-matched dispatch (same uncertainty, target and site)
  // can retain a conditional binding on a reviewed method call.
  if (edge.uncertaintyId && edge.provenance!=='candidate' && !edge.activation && !index.has(branchSite(edge))) return
  if (edge.activation) {
    // Replay only argument bindings. The producer's effects already
    // belong to its call. The later consumption must not run them again.
    for (const step of edge.activation) caller = transfer(inputs,step,caller)
    const producer = edge.activation.at(-1).to
    if (producer===edge.to) return caller
    edge = {from:producer,to:edge.to}
  }
  const site = branchSite(edge), slots = index.get(site)
  const lexical = !edge.uncertaintyId && caller && captures.get(edge.to)
  const relay = !edge.uncertaintyId && caller && edge.provenance==='static' && relays.get(site)
  if (!slots && !lexical && !relay) return
  const args = new Map()
  if (lexical) for (const [key,owner] of lexical)
    if (owner===edge.from && caller.has(key)) args.set(key,caller.get(key))
  if (relay) for (const key of relay) if (caller.has(key)) args.set(key,caller.get(key))
  for (const [slot,values] of slots ?? []) {
    const ids = new Set()
    for (const step of values.values()) {
      const key = parameterKey(step.source,step.sourceIndex)
      if (step.sourceIndex===undefined)
        ids.add(JSON.stringify([step.source,step.resourceKind,step.pathOnly,step.pathRelation]))
      else if (caller?.has(key)) for (const stored of caller.get(key)) {
        const [id,domain,pathOnly,inner] = JSON.parse(stored)
        const kind = domain==='directory' ? domain : step.resourceKind ?? domain
        ids.add(JSON.stringify([id,kind,pathOnly || step.pathOnly || null,composePath(step.pathRelation,inner)]))
      }
      // A forwarded argument of unknown origin cannot exclude another
      // alternative on this invocation.
      else { ids.clear(); break }
    }
    if (ids.size) args.set(slot,ids)
  }
  if (args.size) return args
}

// Include every slot and domain when deduplicating invocations. The order
// of discovery of forwarded values must not consume a second context.
export function argumentValues(args) {
  return args && [...args.keys()].sort().map(i=>[i,[...args.get(i)].sort()])
}
