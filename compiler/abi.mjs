// Link explicit foreign declarations only. An ABI name is not a source
// identifier. A spelling match, arity match or repository adjacency cannot
// establish a call. Reject even two otherwise identical external definitions.
export function linkABI(facts, providers, requests) {
  if (!providers.length && !requests.length) return
  const symbols = new Map(facts.symbols.map(s => [s.id, s]))
  const table = new Map()
  const key = spec => JSON.stringify([spec.abi, spec.name])
  function problem(site, message) {
    const { file, line, column } = site
    facts.problems.push({ file, line, column, message, ...(site.proof?{proof:site.proof}:{}) })
  }
  for (const p of providers) {
    if (!symbols.has(p.id)) throw Error('Missing ABI provider ' + p.id)
    if (!table.has(key(p))) table.set(key(p), [])
    const targets = table.get(key(p))
    if (targets.length) problem(symbols.get(p.id), 'Ambiguous ' + p.abi + ' ABI export ' + p.name)
    targets.push(p)
  }
  // A source snapshot represents one link domain. Never silently join two
  // different shared objects because their exported names happen to coincide.
  const libraries = new Set(requests.map(r=>r.library).filter(Boolean))
  for (const req of requests) {
    const { abi, name, signature, file, line, column, end, from, kind, method } = req
    const targets = table.get(key(req)) ?? []
    const label = abi + ' ABI ' + name
    if (req.library && libraries.size>1) {
      problem(req, 'Ambiguous library link domains for ' + label)
      continue
    }
    if (targets.length !== 1) {
      problem(req, (targets.length ? 'Ambiguous ' : 'Unresolved ') + label)
      continue
    }
    const [target] = targets
    // Integer widths, calling convention and native headers are modeled
    // for one ABI. A Rust cfg target does not retarget the other front ends.
    const unsupported=[req.platform,target.platform].find(p=>p && p!=='x86_64-unknown-linux-gnu')
    if(unsupported) {
      problem(req,label+' cannot be linked for target '+unsupported)
      continue
    }
    const expected = kind === 'call' ? 'function' : 'state'
    if (!signature || signature !== target.signature || symbols.get(target.id).kind !== expected) {
      problem(req, label + ' incompatible or unsupported signature ' +
        (signature || '?') + ' vs ' + (target.signature || '?'))
      continue
    }
    const site = { file, line, column, end, from, via: { abi, name, signature } }
    if (req.proof) site.proof=req.proof
    if (req.resolution) site.resolution=req.resolution
    if (req.library) site.library=req.library
    if (kind === 'call') facts.calls.push({ ...site, to: target.id })
    else facts.accesses.push({ ...site, binding: target.id, kind, method })
  }
}
