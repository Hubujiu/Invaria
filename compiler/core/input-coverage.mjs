import {siteOf,stable} from './util.mjs'

// Positive candidates are the union of values that reached the operation.
// A complete decision also needs to cover each incoming argument. A missing
// transfer at a call is distinct from a transfer whose producer is unknown.
export function inputCoverage(callers,symbols,point,linked,conditional,omitted) {
  return function check() {
    const actuals = [], known = new Set(), parents = new Map()
    const gaps = new Map()
    function missing(kind,owner,index,site,from) {
      if (!site) return
      const item = {...siteOf(site),kind,owner,index,from}
      gaps.set(stable(item),item)
    }
    function parameter(current,id,rows,root) {
      const incoming = callers.get(id) ?? []
      if (!rows.length && !incoming.length && !root)
        missing('external',id,current.index,symbols.get(id),id)
      if (!incoming.length) return
      // A declared (non-static) call can explain the value at this site
      // without providing the stronger proof required to narrow a path.
      // A declaration alone is not an incoming argument. A default can
      // cover a call only after its omission was proven at that exact site.
      const seen = new Set(rows.filter(row=>linked.has(row) ||
        row.kind==='argument' && (conditional.has(row) || row.declared)).map(point))
      // A result or guarded default can be consumed without admitting a
      // caller-specific projection. Keep its original producer and guards.
      const defaults = rows.filter(row=>row.kind==='default' && !linked.has(row))
      for (const site of incoming) if (!seen.has(point(site)) &&
          !(defaults.length===1 && omitted(current,id,site)))
        missing('argument',id,current.index,site,site.from)
    }
    // The same source may feed several arguments, and relays can form
    // cycles. Propagate support back from admitted terminals to a fixed
    // point. A cycle with no terminal cannot borrow a sibling's input.
    function edge(current,row,next) {
      const parent = stable(current)
      if (!parents.has(next)) parents.set(next,new Set())
      parents.get(next).add(parent)
      if (row.kind==='argument' || row.kind==='default') actuals.push({row,next})
    }
    function accept(value) { known.add(stable(value)) }
    function missingSource(row) { missing('source',row.to,row.index,row,row.from) }
    function finish() {
      for (const key of known) for (const parent of parents.get(key) ?? []) known.add(parent)
      for (const {row,next} of actuals) if (!known.has(next)) missingSource(row)
      return [...gaps.values()]
    }
    // Query only after finish() propagated support across forwarding
    // cycles. Keep the complete reachability set private to this walk.
    return {parameter,edge,accept,missingSource,finish,hasSource:key=>known.has(key)}
  }
}
