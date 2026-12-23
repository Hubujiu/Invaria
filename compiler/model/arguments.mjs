import { callSite } from './branches.mjs'
import { pending } from './projection.mjs'

// A global union is useful at a helper's entry. On a particular path,
// carry actual arguments only across a uniquely linked call.
// The transfer proof is emitted by the host, never an approval or a hint.
export const parameterKey = (owner,index)=>JSON.stringify([owner,index])

export function argumentIndex(p,g) {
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

export function transfer({index,captures},edge,caller) {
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

// Include every slot and domain when deduplicating invocations. The order
// of discovery of forwarded values must not consume a second context.
export function argumentValues(args) {
  return args && [...args.keys()].sort().map(i=>[i,[...args.get(i)].sort()])
}
