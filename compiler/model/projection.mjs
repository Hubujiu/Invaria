import { bySite, group, unique, siteOf } from '../core/util.mjs'
import { branchIndex, admits, argumentsFor, visitArguments } from './branches.mjs'
import { pending } from '../core/approval.mjs'

export { pending }
const firstSentence = text => text?.split(/[。！？\r\n]|[.!?]\s/)[0].trim().slice(0,160)
const counts = values => Object.fromEntries([...group(values,x => x)].map(([k,v]) => [k,v.length]))

function traversal(model,branches,symbols) {
  const byFrom = group(model.calls.map((edge,i) => ({edge,i})),row => row.edge.from)
  const bySource = group(model.accesses.map((edge,i) => ({edge,i})),row => row.edge.from)
  const frontiers = group(model.uncertainties.filter(pending),u => u.enclosing)
  const index = branchIndex(branches,model,symbols)
  return function trace(root) {
    const reached = new Map(), queue = [visitArguments(reached,root)]
    const calls = new Set(), effects = new Set(), uncertainFrontiers = new Set()
    let truncated = false
    for (const {id:symbol,values} of queue) {
      for (const {edge,i} of byFrom.get(symbol) ?? []) {
        if (!admits(index,values,symbol,edge)) continue
        const next = visitArguments(reached,edge.to,argumentsFor(index,edge,values))
        if (next===false) truncated = true
        if (next) queue.push(next)
        calls.add(i)
      }
      for (const {edge,i} of bySource.get(symbol) ?? [])
        if (admits(index,values,symbol,edge)) effects.add(i)
      for (const u of frontiers.get(symbol) ?? [])
        if (admits(index,values,symbol,u.site)) uncertainFrontiers.add(u.id)
    }
    return {calls:[...calls],effects:[...effects],uncertainFrontiers:[...uncertainFrontiers],...(truncated && {truncated})}
  }
}

function edgeList(model,facts,home,symbols) {
  const result = []
  const connected = new Set()
  const violations = new Map()
  const writes = new Map()
  const bindings = new Map(model.entities.map(e=>[e.id,e.binding]))
  const risks = new Map()
  for (const d of model.diagnostics) {
    if (d.action !== 'block' || d.rule === 'UNCERTAINTY') continue
    if (d.rule==='CONFIRMED_RISK') risks.set(d.uncertaintyId,d)
    else if (d.rule==='OWNER_WRITE') writes.set([d.file,d.line,d.column,bindings.get(d.entity)].join(':'),d.id)
    else violations.set([d.file,d.line,d.column].join(':'),d.id)
  }
  function add(row,kind,target,index) {
    const source = home.get(row.file)
    const dest = home.get(symbols.get(target)?.file ?? target)
    // Two writes may share the same call site but violate different owners.
    const owner = kind==='write' && writes.get([row.file,row.line,row.column,target].join(':'))
    const diagnostic = owner || violations.get([row.file,row.line,row.column].join(':'))
    if (source === dest && !diagnostic && (row.provenance ?? 'static') === 'static') return
    connected.add(source + '\0' + dest)
    result.push({ ...siteOf(row),source,dest,kind,index,from:row.from,target,
      ...(row.argumentSite && {argumentSite:row.argumentSite}),
      ...(row.operand && {operand:row.operand}),...(row.pathRelations && {pathRelations:row.pathRelations}),
      provenance:row.provenance ?? 'static',...(row.bindingId && {bindingId:row.bindingId}),
      ...(row.uncertaintyId && {uncertaintyId:row.uncertaintyId}),
      ...(diagnostic && {diagnostic}) })
  }
  model.calls.forEach((row,i) => add(row,'call',row.to,i))
  model.accesses.forEach((row,i) => add(row,row.kind,row.binding,i))
  facts.references.forEach((row,i) => add(row,'reference',row.to,i))
  facts.imports.forEach((row,i) => {
    if (violations.has([row.file,row.line,row.column].join(':')) ||
      !connected.has(home.get(row.file) + '\0' + home.get(row.target)))
      add(row,'import',row.target,i)
  })
  for (const u of model.uncertainties.filter(pending)) {
    const risk = risks.get(u.id)
    result.push({ ...u.site,source:u.module,dest:u.targetModules.length === 1 ? u.targetModules[0] : null,
      kind:'uncertainty',from:u.enclosing,uncertaintyId:u.id,status:u.status,
      ...(risk && {diagnostic:risk.id,provenance:risk.provenance}) })
  }
  return result
}

// A decision resolves an invocation, not the later consumption of its
// result. Recompute these links for each projection, leaving L2 untouched.
function deferredProjection(model,facts) {
  const base = facts.deferredResults
  if (!base?.length) return base
  const pendingRows = []
  for (const u of model.uncertainties) if (u.returnedCall) {
    const targets = new Set()
    if (u.status==='resolved' || u.status==='partial')
      for (const call of u.resolution.supplementalFacts.calls ?? []) targets.add(call.to)
    if (pending(u) && u.evidence.flow?.role==='invoke' && !u.evidence.flow.consumption)
      for (const target of u.evidence.flow.targets) targets.add(target)
    for (const to of targets) pendingRows.push({...siteOf(u.site),from:u.enclosing,to,
      uncertaintyId:u.id,consumption:'forward'})
  }
  if (!pendingRows.length) return base
  const key = e=>JSON.stringify([e.from,e.to,e.line,e.column,e.end])
  const seen = new Set(base.map(key))
  const upstream = group([...pendingRows,...(facts.returnTransfers ?? [])],e=>e.to)
  const producers = new Set(base.map(e=>e.from))
  const result = [...base]
  for (const producer of producers) for (const e of upstream.get(producer) ?? []) {
    if (seen.has(key(e))) continue
    seen.add(key(e))
    producers.add(e.from)
    result.push(e)
  }
  return result.sort(bySite)
}

export function deriveL3(model,facts) {
  const home = new Map(model.modules.flatMap(m => m.files.map(file => [file,m.id])))
  const symbolMap = new Map([...facts.symbols,...facts.resources].map(s => [s.id,s]))
  const publicIds = new Set([...Object.values(facts.exports),
    ...model.entities.flatMap(e => e.targets),...facts.operations.map(o => o.entry).filter(Boolean)])
  const trace = traversal(model,facts.branches,symbolMap)
  const capabilities = []
  for (const s of facts.symbols) {
    if (s.kind !== 'function' || !publicIds.has(s.id)) continue
    capabilities.push({ id:s.id, module:home.get(s.file), name:s.name, signature:s.signature,
      summary:firstSentence(s.doc) || s.signature || s.name,site:siteOf(s), ...trace(s.id) })
  }
  const files = new Map(facts.files.map(f => [f.file,f]))
  const byModule = group(capabilities,c => c.module)
  const uncertain = group(model.uncertainties,u => u.module)
  const outgoing = group(model.dependencies,d => d.from)
  const confirmed = group([...model.calls,...model.accesses],row=>home.get(row.file))
  const modules = model.modules.map(m => {
    const entries = byModule.get(m.id) ?? []
    const owned = model.entities.filter(e => e.owner === m.id).map(e => e.id)
    const stored = model.entities.filter(e => e.storage === m.id).map(e => e.id)
    const languages = unique(m.files.map(f => files.get(f)?.language).filter(Boolean))
    const frameworks = unique(m.files.flatMap(f => files.get(f)?.frameworks ?? []))
    const roles = [...(owned.length ? ['负责 ' + owned.join('、')] : []),...(stored.length ? ['存储 ' + stored.join('、')] : [])]
    const apis = entries.slice(0,3).map(c => c.name)
    const doc = entries.find(c=>symbolMap.get(c.id)?.doc)?.summary
    const summary = [...roles,...(doc ? [doc] : apis.length ? ['入口 ' + apis.join(' · ')] : [])].join('，') ||
      m.files.slice(0,2).map(f => f.split('/').at(-1)).join(' · ') || m.roots.join(' · ')
    return { ...m,summary,owned,stored,languages,frameworks,confirmed:(confirmed.get(m.id) ?? []).length,entries:entries.map(c => c.id),
      pending:(uncertain.get(m.id) ?? []).filter(pending).length,dependencies:(outgoing.get(m.id) ?? []).map(d => d.to) }
  })
  const coverage = {
    symbolProviders:facts.symbolProviders ?? [],reasoning:model.reasoning.summary,files:facts.files.length, languages:counts(facts.files.map(f => f.language ?? 'unmodeled')),
    frameworks:counts(facts.files.flatMap(f => f.frameworks)), skipped:facts.skipped,
    statuses:counts(model.uncertainties.map(u => u.status)),scopes:counts(model.uncertainties.map(u => u.scope)),
    resolvedBy:counts(model.uncertainties.filter(u => u.status === 'resolved').map(u => u.resolution.provenance.actor)),
    unmodeled:facts.files.filter(f => !f.language).map(f => f.file),
    boundaries:model.uncertainties.filter(u => ['unmodeled-boundary','unbound-client'].includes(u.kind)).map(u => u.id),
    parseErrors:facts.parseErrors
  }
  const business = model.uncertainties.filter(u=>u.resolution?.business)
  if (business.length) coverage.bindings = counts(business.map(u=>u.status))
  const activity = {'symbol-provider':Object.fromEntries(coverage.symbolProviders.map(p=>[p.id,p.hints])),language:coverage.languages,framework:coverage.frameworks,
    linker:counts([...facts.calls,...facts.accesses,...facts.references].map(c=>c.plugin))}
  coverage.plugins = (facts.plugins ?? []).map(plugin => ({...plugin,active:activity[plugin.kind][plugin.id] ?? 0}))
  return { schema:3,variant:model.variant,verdict:model.verdict,reasoning:model.reasoning,
    ...(facts.candidateSets && {candidateSets:facts.candidateSets}),
    ...(facts.functionInputs && {functionInputs:facts.functionInputs}),
    ...(facts.branches && {branches:facts.branches}),
    ...(facts.deferredResults && {deferredResults:deferredProjection(model,facts)}),
    topology:{ modules,edges:edgeList(model,facts,home,symbolMap),dependencies:model.dependencies },
    entities:model.entities,contracts:model.contracts,symbols:[...symbolMap.values()],files:facts.files,
    capabilities,uncertainties:model.uncertainties,coverage,diagnostics:model.diagnostics,
    calls:model.calls,accesses:model.accesses,references:facts.references,imports:facts.imports,operations:facts.operations }
}
