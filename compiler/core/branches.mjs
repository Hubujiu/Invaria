import {bySite,digest,ensure,group,unique} from './util.mjs'
import {componentDigests} from './component-digests.mjs'

export function insideRange(r,site) {
  return r.file===site.file &&
    (r.line<site.line || r.line===site.line && r.column<=site.column) &&
    (r.end>site.line || r.end===site.line && r.endColumn>site.column)
}

// A condition for one possible callee cannot remove the unresolved
// operation, its arguments, another alternative or a nearby static edge.
export function coversGuard(guard,edge) {
  return (!guard.target || guard.target===edge.to && guard.uncertaintyId===edge.uncertaintyId) &&
    insideRange(guard,edge)
}

// A mixed result is not a failed test. An unknown or partially matching
// input must keep both paths, including after forwarding and suspension.
export function literalMatch(guard,value) {
  if (!value) return
  const accepts = v=>(guard.literals ? guard.literals.includes(v) : guard.literal===v)===guard.when
  if (!Array.isArray(value)) return accepts(value)
  const match = accepts(value[0])
  if (value.every(v=>accepts(v)===match)) return match
}

// The parser owns ranges and immutable inputs. Never accept either from a
// model response, a framework hint or an imported review.
export function checkBranches(syntax,symbols,index,plugin) {
  const scope = (row,module)=>{
    const lines = index.check(row), owner = symbols.get(row.from)
    ensure(module && row.from===row.file+'#<module>' || owner?.kind==='function' &&
      owner.file===row.file && owner.line<=row.line && owner.end>=row.end &&
      (owner.line!==row.line || owner.column<=row.column),
    'PLUGIN_CONTRACT',plugin+': invalid branch scope')
    return lines
  }
  for (const row of syntax.guards ?? []) {
    const lines = scope(row,false)
    index.check({file:row.file,line:row.end,column:row.endColumn})
    const start = lines.span(row.line).begin+row.column-1
    const stop = lines.span(row.end).begin+row.endColumn-1
    ensure(start<stop,'PLUGIN_CONTRACT',plugin+': empty or reversed branch span')
  }
  const checkCall = row=>{
    scope(row,row.sourceIndex===undefined)
    // A package initializer can import a member from its own export table.
    ensure(!row.imported || row.to.indexOf('#')>0 && !row.to.endsWith('#'),
      'PLUGIN_CONTRACT',plugin+': invalid imported argument target')
  }
  for (const row of syntax.actuals ?? []) checkCall(row)
  for (const row of syntax.untrackedReturns ?? []) scope(row,false)
  for (const row of syntax.callShapes ?? []) {
    checkCall(row)
    ensure(Number.isSafeInteger(row.positional) && !row.absent?.some(i=>i>=row.positional),
      'PLUGIN_CONTRACT',plugin+': invalid fixed argument list')
  }
}

const call = e=>JSON.stringify([e.file,e.line,e.column,e.end ?? e.line,e.from,e.to])
const slot = (id,i)=>JSON.stringify([id,i])

// Join only an exact call or an independently evidenced open dispatch. A
// target named in a later resolution cannot manufacture an input witness.
// Work backwards from used slots to avoid retaining unrelated literals.
export function bindBranches(facts,language,symbols) {
  if (!language) return
  const guards = [], inputs = [], selections = []
  for (const {ir} of language.values()) {
    for (const row of ir.syntax?.guards ?? []) (row.target ? selections : guards).push(row)
    for (const row of ir.syntax?.actuals ?? []) inputs.push(row)
  }
  if ((!guards.length && !selections.length) || !inputs.length) return
  const sites = new Map()
  const record = (key,id)=>sites.set(key,sites.has(key) ? null : id)
  const pending = new Set()
  for (const {imported,...row} of inputs) {
    if (imported) row.to = Object.hasOwn(facts.exports,row.to) && facts.exports[row.to]
    const target = symbols.get(row.to)
    if (target?.kind!=='function' || language.get(target.file)?.plugin!==language.get(row.file)?.plugin) continue
    pending.add(row)
  }
  if (!pending.size) return
  for (const row of facts.calls) record(call(row),'')
  const deferred = new Set()
  for (const row of facts.references ?? []) if (row.context==='deferred' && symbols.get(row.to)?.execution==='await') {
    const key = call(row)
    record(key,'')
    deferred.add(key)
  }
  const wanted = new Set(Array.from(pending,call))
  const dispatch = []
  const producers = new Map()
  const selected = row=>call({...row,to:row.target})
  for (const row of selections) wanted.add(selected(row))
  for (const u of facts.uncertainties) {
    const {flow} = u.evidence
    if (u.kind==='conditional-inactive' || u.subject.kind!=='call' ||
      !['may-call','unknown-effect'].includes(u.subject.effectBound)) continue
    if (flow?.consumption) {
      for (const step of flow.activation ?? []) if (step.conditional) producers.set(call(step),step)
      // A handle can be created before the branch that resumes it. Keep
      // that branch in downstream review evidence. Only the creation
      // supplies arguments, and neither site establishes a static call.
      if (flow.role==='invoke') for (const to of flow.targets) {
        const edge = {...u.site,from:u.enclosing,to,uncertaintyId:u.id}
        if (symbols.get(to)?.kind==='function' && !producers.has(call(edge))) dispatch.push(edge)
      }
      continue
    }
    // A boundary can be reported by a different layer. Retain only the
    // unique declaration proven by the host from the language's value flow,
    // never a name suggested by a framework, index, model or resolution.
    const local = u.layer==='language'
    if (!local && !(u.layer==='framework' && flow?.role==='invoke' && flow.declared &&
        !flow.truncated && flow.targets.length===1)) continue
    const targets = new Set(local ? u.evidence.candidates.map(c=>c.symbolId) : [])
    if (flow?.role==='invoke') for (const id of flow.targets) targets.add(id)
    for (const to of targets) {
      const key = call({...u.site,from:u.enclosing,to})
      if (wanted.has(key)) record(key,u.id)
      // A conditional dispatch can control a later review even when it
      // forwards no selector. Only use the original language witness,
      // never a business suggestion, search result or accepted decision.
      if (flow?.role==='invoke' && flow.targets.includes(to) && symbols.get(to)?.kind==='function')
        dispatch.push({...u.site,from:u.enclosing,to,uncertaintyId:u.id})
    }
  }
  // One creation may have multiple consumers. Supply its values only to
  // the activation step. Neither the creation issue nor an arbitrary new
  // decision can enter the coroutine with these arguments.
  for (const [key,step] of producers) {
    record(key,'')
    deferred.add(key)
    dispatch.push(step)
  }
  for (const row of selections) {
    const uncertaintyId = sites.get(selected(row))
    if (uncertaintyId && symbols.get(row.target)?.kind==='function')
      guards.push({...row,uncertaintyId})
  }
  if (!guards.length) return
  const unique = new Map()
  for (const row of pending) {
    const at = call(row), id = sites.get(at)
    if (id==null) continue
    if (id) row.uncertaintyId = id
    if (deferred.has(at)) row.deferred = true
    const key = slot(at,row.index)
    unique.set(key,unique.has(key) ? null : row)
  }
  const edges = group([...unique.values()].filter(Boolean),row=>slot(row.to,row.index))
  // Lexical parameters survive suspension. An arbitrary returned object,
  // callback or nested declaration cannot claim a producer's arguments.
  const parents = new Map(), captures = []
  for (const {from,to,consumption} of facts.deferredResults ?? [])
    if (consumption!=='forward' && consumption!=='await' && symbols.get(to)?.inlineIn===from)
      parents.set(to,from)
  const needed = new Set(), actuals = []
  function need(to,index) {
    const id = slot(to,index)
    if (needed.has(id)) return
    needed.add(id)
    const from = parents.get(to)
    if (from && typeof index==='number') {
      captures.push({from,to,index})
      needed.add(slot(from,index))
    }
  }
  for (const g of guards) need(g.from,g.index)
  for (const id of needed) for (const row of edges.get(id) ?? []) {
    actuals.push(row)
    if (row.sourceIndex!==undefined) need(row.from,row.sourceIndex)
  }
  if (actuals.length) {
    facts.branches = {guards:guards.sort(bySite),actuals:actuals.sort(bySite)}
    if (captures.length) facts.branches.captures = captures
    bindBranchEvidence(facts,symbols,dispatch)
  }
}

// A constant can change through an alias while the syntax at the call and
// the guarded declaration remains identical. Seal semantic inputs in source
// order, independently of their physical positions. Only the retained slots
// participate. A new decision must never enter this graph.
function bindBranchEvidence(facts,symbols,dispatch) {
  const {guards,captures} = facts.branches
  // Include the lexical dependency when invalidating a decision, without
  // representing a suspended body as a call in either graph.
  const actuals = captures ? [...facts.branches.actuals,...captures.map(c=>({...c,sourceIndex:c.index}))] :
    facts.branches.actuals
  const tests = group(guards,g=>g.from), out = group(actuals,a=>a.from), into = group(actuals,a=>a.to)
  // A helper can supply all of the downstream inputs itself. Even a call
  // with no arguments must retain the semantics reached through that helper.
  const callers = group(facts.calls,e=>e.to), active = new Set([...out.keys(),...into.keys()])
  const edges = new Map()
  for (const id of active) for (const {from} of callers.get(id) ?? []) {
    active.add(from)
    if (!edges.has(from)) edges.set(from,new Set())
    edges.get(from).add(id)
  }
  const downstream = componentDigests(id=>{
    const calls = out.get(id) ?? []
    return {local:[
      (tests.get(id) ?? []).map(g=>[g.index,g.literal ?? g.literals,g.when,...(g.target ? [g.target,g.uncertaintyId] : [])]),
      calls.map(a=>[a.to,a.index,a.literal ?? a.literals,a.sourceIndex])
    ],targets:unique([...calls.map(a=>a.to),...(edges.get(id) ?? [])])}
  })
  // A call can be controlled by a parameter it never forwards. Follow only
  // the branch containing that call, then retain the dependence through
  // ordinary unguarded helpers, including recursive wrappers.
  const routes = [...facts.calls,...dispatch]
  const incoming = new Map(), controlled = new Set(), byCaller = group(routes,c=>c.from)
  function condition(edge,terms) {
    if (!incoming.has(edge.to)) incoming.set(edge.to,[])
    incoming.get(edge.to).push([edge.from,terms])
    controlled.add(edge.to)
  }
  const controls = new Map()
  for (const edge of routes) {
    const guards = tests.get(edge.from)
    if (!guards || !into.has(edge.from)) continue
    const terms = guards.filter(g=>coversGuard(g,edge)).map(g=>[g.index,g.literal ?? g.literals,g.when])
    if (terms.length) controls.set(edge,terms)
  }
  for (const [edge,terms] of controls) condition(edge,terms)
  for (const id of controlled) for (const edge of byCaller.get(id) ?? [])
    if (!controls.has(edge)) condition(edge,[])
  const upstream = componentDigests(id=>{
    const inputs = into.get(id) ?? []
    const gates = incoming.get(id) ?? []
    return {local:[inputs.map(a=>[a.from,a.index,a.literal ?? a.literals,a.sourceIndex]),gates],
      targets:unique([...inputs.filter(a=>a.sourceIndex!==undefined).map(a=>a.from),...gates.map(g=>g[0])])}
  })
  const basis = new Map()
  for (const owner of active) {
    const sha = downstream(owner)
    basis.set(owner,sha)
    const s = symbols.get(owner)
    if (s) s.branchDigest = sha
  }
  for (const u of facts.uncertainties) {
    const {flow} = u.evidence
    const providers = unique([u.enclosing,...(flow?.targets ?? []),...(flow?.origins ?? [])]).filter(id=>basis.has(id))
    if (!providers.length && !controlled.has(u.enclosing)) continue
    u.dependencyDigest = digest([u.dependencyDigest,providers.map(id=>[id,basis.get(id)]),
      into.has(u.enclosing) || controlled.has(u.enclosing) ? upstream(u.enclosing) : null])
  }
}
