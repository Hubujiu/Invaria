import { eachBuild } from '../../core/stage.mjs'
import { staticCandidates } from '../../core/facts.mjs'
import { conclusions, pathConclusion } from '../../model/reasoning.mjs'
import { pathEdges } from '../../model/paths.mjs'
import { defaults } from '../../core/policy.mjs'
import { bySite, group, unique } from '../../core/util.mjs'
import { L1Model, validate } from '../../core/schema.mjs'
import { extendReview } from '../../model/review-paths.mjs'
import { admits, argumentsFor, branchIndex, visitArguments } from '../../model/branches.mjs'

// A local alternative does not close a dispatch. Look for imports still
// used in its enclosing scope, without treating unrelated imports or a
// separately linked call as evidence for the dispatch.
function scopedImports(facts,lexical,store) {
  const files = lexical ?? new Map(), scopes = new Map()
  const site = a=>a.file+'\0'+a.line+':'+a.column
  let anchors,linked
  function select(u,imports) {
    const {file} = u.site
    if (!lexical && !files.has(file)) files.set(file,store.lexical(facts.variant,file))
    const names = new Set(files.get(file)?.[u.enclosing])
    if (!names.size) return []
    anchors ??= group(facts.anchors.filter(a=>a.kind==='import-anchor' || a.kind==='decl-anchor'),site)
    linked ??= group([...facts.calls,...facts.accesses,...facts.references],e=>e.from)
    for (const e of linked.get(u.enclosing) ?? []) names.delete(e.to ?? e.binding)
    return imports.filter(imp=>imp.names.some(name=>names.has(imp.target+'#'+name)) ||
      (anchors.get(site(imp)) ?? []).some(a=>a.kind==='decl-anchor' ? names.has(a.symbolId) :
        a.module && names.has('import:'+a.module+'#*')))
  }
  return (u,imports)=>{
    if (!scopes.has(u.enclosing)) scopes.set(u.enclosing,select(u,imports))
    return scopes.get(u.enclosing)
  }
}

export const scope = eachBuild('l1.scopeUncertainties',({model,context,facts,lexical},work,{store}) => {
  const { home,symbols,byBinding } = context
  const owners = new Set(model.entities.map(e => e.owner))
  const byTable = new Map(), databaseEntities = new Set()
  const protectedPaths = new Map()
  function connect(fn,id) {
    if (!fn) return
    if (!protectedPaths.has(fn)) protectedPaths.set(fn,new Set())
    protectedPaths.get(fn).add(id)
  }
  for (const entity of byBinding.values()) {
    const s = symbols.get(entity.binding)
    if (s?.table || s?.storage==='sql-table') {
      databaseEntities.add(entity.id)
      for (const name of [s.name,s.table].filter(Boolean)) {
        const key = name.toLowerCase()
        if (!byTable.has(key)) byTable.set(key,new Set())
        byTable.get(key).add(entity.id)
      }
    }
    connect(entity.binding,entity.id)
    for (const entry of entity.targets) connect(entry,entity.id)
  }
  const seeds = model.accesses.filter(a=>byBinding.has(a.binding)).map(a=>[a.from,byBinding.get(a.binding).id])
  for (const {symbol,entity} of store.upstream(model.calls,seeds)) connect(symbol,entity)
  const imports = group(facts.imports.filter(imp=>!imp.typeOnly && owners.has(home.get(imp.target)) &&
    home.get(imp.target)!==home.get(imp.file)),imp=>imp.file)
  const inScope = scopedImports(facts,lexical,store)
  for (const u of model.uncertainties) {
    const { subject } = u
    const origin = home.get(u.site.file)
    // A manager can reach storage through its model's fields. Include
    // these resources in review scope, without manufacturing a write or
    // requiring every method to access every field of its model.
    if (subject.kind==='resource' && subject.effectBound==='may-write' && u.status!=='resolved') {
      const fields = symbols.get(subject.targetSymbol)?.fileFields ?? []
      const stores = unique([...fields,...(u.storageUses ?? [])].map(f=>f.storage).filter(Boolean))
      if (stores.length) u.relatedResources = stores
    }
    const possible = staticCandidates(facts,u)
    const fileOf = id=>symbols.get(id)?.file ?? id.split('#')[0]
    // A reviewed local target must not erase the original review boundary
    // or make owner rules appear independent of that decision.
    const staticModules = unique([...possible.map(fileOf),
      ...u.evidence.candidates.map(c => c.file),subject.targetFile].filter(Boolean).map(f => home.get(f)).filter(Boolean))
    let targets = staticModules
    if (u.status==='resolved') {
      const extra = u.resolution.supplementalFacts
      const added = [...(extra.calls ?? []).map(c=>c.to),...(extra.accesses ?? []).map(a=>a.binding)]
      possible.push(...added)
      targets = unique([...staticModules,...added.map(id=>home.get(fileOf(id))).filter(Boolean)])
    }
    const tables = byTable.get(subject.resourceName?.toLowerCase())
    const unresolvedResource = subject.kind === 'resource' && !subject.resourceName &&
      (u.kind === 'dynamic-query' || u.kind === 'unbound-client') && byTable.size
    // A local callback in an owner module alone is not an owner boundary.
    // A dispatch window describes a subset of the target function. The
    // review relation below visits only the selected statements.
    const unrestricted = id=>!u.evidence.dispatchWindows?.some(w=>w.target===id)
    const touched = unique(possible.filter(unrestricted).flatMap(id=>[...(protectedPaths.get(id) ?? [])]))
    const ownerAccess = targets.some(t => t !== origin && (owners.has(t) || owners.has(origin))) || touched.length>0
    // An unrelated import elsewhere in the file does not bind a parameter.
    // Passing a protected target as an argument has its own escape evidence.
    const open = !u.evidence.candidateSetClosed && !subject.parameter &&
      ['dynamic-key','dynamic-dispatch','reflection'].includes(u.kind)
    const runtime = open ? imports.get(u.site.file) ?? [] : []
    const importedOwners = staticModules.length ? [] : runtime.map(imp=>home.get(imp.target))
    const importsOwner = importedOwners.length > 0
    // A definition hint can broaden the search. It cannot close an open
    // dispatch, displace imported owners, or narrow the original entity set.
    // A withdrawn edge cannot prove reachability. Retain its former scope
    // when deciding which owners should review a newly stale dispatch.
    const old = u.status==='stale' ? u.resolution.supplementalFacts : {}
    const names = (u.evidence.symbolHints ?? []).map(h=>h.symbolId)
    const flow = u.evidence.flow
    const staticHints = [...names,...(u.relatedResources ?? []),...(flow?.targets ?? [])]
    const businessHints = [...(u.businessTargets ?? []),...(old.calls ?? []).map(e=>e.to),...(old.accesses ?? []).map(e=>e.binding)]
    const hints = [...staticHints,...businessHints]
    const hinted = hints.map(id=>home.get(fileOf(id))).filter(Boolean)
    const related = hints.filter(unrestricted).flatMap(id=>[...(protectedPaths.get(id) ?? [])])
    const hintedBoundary = hinted.some(t=>t!==origin && (owners.has(t) || owners.has(origin)))
    const scopeFor = (modules,critical) => u.kind === 'conditional-inactive' ? 'INACTIVE_OR_UNMODELED' :
      critical || tables || unresolvedResource || ownerAccess || importsOwner ? 'CRITICAL_PROTECTED' :
      modules.some(t => t !== origin) ? 'CROSS_BOUNDARY' :
      u.kind === 'unmodeled-boundary' ? 'INACTIVE_OR_UNMODELED' : 'INTERNAL_CONTAINED'
    u.module = origin
    u.targetModules = unique([...targets,...importedOwners,...hinted])
    u.scope = scopeFor(u.targetModules,related.length || hintedBoundary)
    // Custom policies may treat an internal dispatch more strictly than a
    // cross-module one. A candidate alone cannot relax that original action.
    function priorScope(ids) {
      const original = ids.map(id=>home.get(fileOf(id))).filter(Boolean)
      const protectedHint = ids.some(id=>unrestricted(id) && protectedPaths.has(id)) ||
        original.some(t=>t!==origin && (owners.has(t) || owners.has(origin)))
      return scopeFor([...targets,...importedOwners,...original],protectedHint)
    }
    if (u.relatedResources || flow) {
      const before = priorScope([...names,...businessHints])
      if (before!==u.scope) u.scopeBeforeResources = before
    }
    if (businessHints.length) {
      const before = priorScope(staticHints)
      if (before!==u.scope) u.scopeBeforeBinding = before
      // Either kind of hint may be the first to cross a boundary. Check
      // the unaugmented dispatch too, regardless of their order of arrival.
      if (u.relatedResources || flow) {
        const original = priorScope(names)
        if (![u.scope,before,u.scopeBeforeResources].includes(original)) u.scopeBeforeBoth = original
      }
    }
    // Keep a known resource identity separate from its module. In
    // particular a stale write is not evidence about every sibling.
    const precise = u.evidence.dispatchWindows || flow?.role==='receiver' && flow.targets.length ||
      !staticModules.length && related.length && (flow?.targets.length || businessHints.length)
    u.entities = touched.length ? touched : model.entities.filter(e => tables?.has(e.id) || unresolvedResource && databaseEntities.has(e.id) ||
      importedOwners.includes(e.owner) || !precise &&
        (origin!==e.owner && u.targetModules.includes(e.owner) || ownerAccess && origin===e.owner)).map(e=>e.id)
    if (hints.length) u.entities = unique([...u.entities,...related,...model.entities
      .filter(e=>!precise && hintedBoundary && (hinted.includes(e.owner) || origin===e.owner)).map(e=>e.id)])
    // A known alternative may itself reach one protected entity. Keep
    // independent imported owners in the review set alongside that witness.
    let additional = touched.length ? importedOwners : []
    if (runtime.length && subject.kind==='call' && !subject.targetFile && staticModules.length) {
      // A known branch may be in any module. When the parser provides
      // expression-level import identities, prefer them over a function-wide
      // approximation and intersect with real runtime imports.
      const selected = subject.dispatchFiles ? runtime.filter(imp=>subject.dispatchFiles.includes(imp.target)) :
        inScope(u,runtime)
      additional = selected.map(imp=>home.get(imp.target))
    }
    if (additional.length) {
      if (u.scope!=='CRITICAL_PROTECTED') u.scopeBeforeImports = u.scope
      u.scope = 'CRITICAL_PROTECTED'
      u.targetModules = unique([...u.targetModules,...additional])
      u.entities = unique([...u.entities,...model.entities.filter(e=>additional.includes(e.owner)).map(e=>e.id)])
    }
    // A bounded value search must not hide an unvisited protected target.
    if (flow?.truncated && !flow.previewOnly) {
      u.scopeBeforeTruncation = u.scope
      u.scope = owners.size ? 'CRITICAL_PROTECTED' : 'CROSS_BOUNDARY'
      u.entities = unique([...u.entities,...model.entities.map(e=>e.id)])
    }
  }
  extendReview(model,facts,{...context,databaseEntities},store)
})

export const paths = eachBuild('l1.computePaths',({model,facts}) => {
  const invalid = model.diagnostics.filter(d=>['PARSE_ERROR','BINDING','ENTRY','CONTEXT_LIMIT'].includes(d.rule))
  const possible = group(model.uncertainties,u => u.enclosing)
  const outgoing = group(model.calls,c => c.from)
  const branches = branchIndex(facts.branches)
  for (const entity of model.entities) {
    const upstream = model.uncertainties.filter(u => u.action !== 'none' && u.entities.includes(entity.id))
    entity.uncertainFrontiers = upstream.map(u => u.id)
    entity.proofs = entity.targets.map((entry,index) => {
      const path = entity.paths[index]
      const frontiers = new Set(), assumed = new Set()
      const reached = new Map(), queue = [visitArguments(reached,entry)]
      let truncated = false
      for (const {id,values} of queue) {
        for (const hit of possible.get(id) ?? []) if (admits(branches,values,id,hit.site))
          (hit.action==='none' ? assumed : frontiers).add(hit.id)
        for (const step of outgoing.get(id) ?? []) if (admits(branches,values,id,step)) {
          const next = visitArguments(reached,step.to,argumentsFor(branches,step,values))
          if (next===false) truncated = true
          if (next) queue.push(next)
        }
      }
      for (const u of upstream) if (u.module!==entity.owner && u.targetModules.includes(entity.owner) || u.scopeBeforeTruncation) frontiers.add(u.id)
      const files = new Set([...reached.keys()].filter(Boolean).map(key=>key.split('#')[0]))
      for (const d of invalid) if (d.rule==='CONTEXT_LIMIT' ? d.entity===entity.id && d.entry===entry :
        d.entity===entity.id || files.has(d.file)) frontiers.add(d.id)
      const segments = path ? pathEdges(model,path) : []
      return { entry,provenance:segments.map(edge => edge.provenance),
        ...pathConclusion(path && segments,[...frontiers],assumed,!entry || truncated,!!path?.staticPath),
        ...(truncated && {truncated}),uncertainFrontier:truncated || frontiers.size > 0,uncertainFrontiers:[...frontiers] }
    })
  }
})

export const evaluate = eachBuild('l1.evalUncertaintyPolicy',({model,context}) => {
  const { policy,report } = context
  model.uncertaintyPolicy = { ...defaults,...policy.uncertainty }
  for (const u of model.uncertainties) {
    if (['resolved','dismissed'].includes(u.status)) { u.action = 'none'; continue }
    u.action = u.status === 'confirmed-risk' ? 'block' : model.uncertaintyPolicy[u.scope]
    // An unseen candidate may be internal or cross a boundary even if a
    // protected entity exists. A custom policy can order these differently.
    const hidden = u.evidence.flow?.truncated && !u.evidence.flow.previewOnly ? ['INTERNAL_CONTAINED','CROSS_BOUNDARY'] : []
    for (const scope of [u.scopeBeforeResources,u.scopeBeforeBinding,u.scopeBeforeBoth,u.scopeBeforeImports,u.scopeBeforeTruncation,u.scopeBeforePropagation,...hidden]) {
      if (!scope) continue
      const prior = model.uncertaintyPolicy[scope]
      if (prior==='block' || prior==='review' && u.action==='warn') u.action = prior
    }
    if ((u.status==='escalated' || u.status==='stale' && u.resolution.business) && u.action==='warn')
      u.action = 'review'
    report(u.status === 'confirmed-risk' ? 'CONFIRMED_RISK' : 'UNCERTAINTY',u.site,u.reason.summary,
      { uncertaintyId:u.id,action:u.action,scope:u.scope,status:u.status,provenance:u.status==='confirmed-risk' ? u.resolution.provenance.actor : 'static' })
  }
})

export const seal = eachBuild('l1.sealModel',({model,context}) => {
  model.diagnostics.sort(bySite)
  model.reasoning = conclusions(model,context.policy)
  model.verdict = model.diagnostics.some(d => d.action === 'block') ? 'blocked' :
    model.diagnostics.some(d => d.action === 'review') ? 'review' : 'pass'
  validate(L1Model,model,'L1 model','INVALID_MODEL')
})
