import {bySite,ensure,group} from './util.mjs'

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
  for (const row of syntax.actuals ?? []) {
    scope(row,row.sourceIndex===undefined)
    // A package initializer can import a member from its own export table.
    ensure(!row.imported || row.to.indexOf('#')>0 && !row.to.endsWith('#'),
      'PLUGIN_CONTRACT',plugin+': invalid imported argument target')
  }
}

const call = e=>JSON.stringify([e.file,e.line,e.column,e.end ?? e.line,e.from,e.to])
const slot = (id,i)=>JSON.stringify([id,i])

// Join only an exact call or an independently evidenced open dispatch. A
// target named in a later resolution cannot manufacture an input witness.
// Work backwards from used slots to avoid retaining unrelated literals.
export function bindBranches(facts,language,symbols) {
  if (!language) return
  const guards = [], inputs = []
  for (const {ir} of language.values()) {
    for (const row of ir.syntax?.guards ?? []) guards.push(row)
    for (const row of ir.syntax?.actuals ?? []) inputs.push(row)
  }
  if (!guards.length || !inputs.length) return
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
  const wanted = new Set(Array.from(pending,call))
  for (const u of facts.uncertainties) {
    if (u.layer!=='language' || u.kind==='conditional-inactive' || u.subject.kind!=='call' ||
      !['may-call','unknown-effect'].includes(u.subject.effectBound) || u.evidence.flow?.consumption) continue
    const targets = new Set(u.evidence.candidates.map(c=>c.symbolId))
    if (u.evidence.flow?.role==='invoke') for (const id of u.evidence.flow.targets) targets.add(id)
    for (const to of targets) {
      const key = call({...u.site,from:u.enclosing,to})
      if (wanted.has(key)) record(key,u.id)
    }
  }
  const unique = new Map()
  for (const row of pending) {
    const at = call(row), id = sites.get(at)
    if (id==null) continue
    if (id) row.uncertaintyId = id
    const key = slot(at,row.index)
    unique.set(key,unique.has(key) ? null : row)
  }
  const edges = group([...unique.values()].filter(Boolean),row=>slot(row.to,row.index))
  const needed = new Set(guards.map(g=>slot(g.from,g.index)))
  const actuals = []
  for (const id of needed) for (const row of edges.get(id) ?? []) {
    actuals.push(row)
    if (row.sourceIndex!==undefined) needed.add(slot(row.from,row.sourceIndex))
  }
  if (actuals.length) facts.branches = {guards:guards.sort(bySite),actuals:actuals.sort(bySite)}
}
