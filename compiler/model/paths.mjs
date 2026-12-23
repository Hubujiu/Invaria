// Paths in the stored model are indexes into the confirmed graph. Keep their
// original numbering when traversing just the static subset.
export function pathEdges(view,path) {
  return [...path.calls.map(i=>view.calls[i]),view.accesses[path.write]]
}

// Build a reverse call index once, then search from each entity's writes.
// Traversal stops at the owner boundary. Cross-language edges already carry
// the same from/to IDs as every other call. No language matching here.
export function writeIndex(facts, home, symbols) {
  const callers = new Map(), writes = new Map()
  function add(map, key, value) {
    let rows = map.get(key)
    if (!rows) map.set(key, rows = [])
    rows.push(value)
  }
  for (const [i, c] of facts.calls.entries()) {
    const same = home.get(c.file) === home.get(symbols.get(c.to).file)
    if (same) add(callers, c.to, i)
  }
  for (const [i, a] of facts.accesses.entries()) {
    if (a.kind === 'write') add(writes, a.binding, i)
  }
  function search(entity,staticOnly) {
    // Distances decrease strictly along 'next', including in recursive SCCs.
    // Break equal-length ties deterministically by original call site order.
    const next = new Map()
    for (const i of writes.get(entity.binding) ?? []) {
      const a = facts.accesses[i]
      if (staticOnly && a.uncertaintyId) continue
      if (home.get(a.file) === entity.owner && !next.has(a.from))
        next.set(a.from, { distance: 0, write: i })
    }
    for (const [to, hop] of next) {
      for (const i of callers.get(to) ?? []) {
        if (staticOnly && facts.calls[i].uncertaintyId) continue
        const { from } = facts.calls[i], prior = next.get(from)
        if (!prior || (prior.distance === hop.distance+1 && prior.call > i))
          next.set(from, { distance: hop.distance+1, call: i })
      }
    }
    // Store compact references into the normalized fact lists, without
    // embedding source copies. Both web and CLI consumers see the same path.
    return function trace(start) {
      if (!next.has(start)) return null
      const calls = []
      let step = next.get(start)
      while (step.distance) {
        calls.push(step.call)
        step = next.get(facts.calls[step.call].to)
      }
      return { calls, write: step.write }
    }
  }
  function paths(entity) {
    const confirmed = search(entity,false)
    let direct
    return start=>{
      const path = confirmed(start)
      if (!path || !facts.accesses[path.write].uncertaintyId &&
          !path.calls.some(i=>facts.calls[i].uncertaintyId)) return path
      // An approval can shorten the path or win a tie. Recover the independent
      // proof once per entity, including for sibling entry-scope checks.
      const staticPath = (direct ??= search(entity,true))(start)
      if (!staticPath) return path
      return staticPath.calls.length===path.calls.length ? staticPath : {...path,staticPath}
    }
  }
  return { paths }
}
