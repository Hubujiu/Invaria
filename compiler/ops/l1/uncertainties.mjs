import { eachBuild } from '../../core/stage.mjs'
import { candidateIds } from '../../core/facts.mjs'
import { defaults } from '../../core/policy.mjs'
import { bySite, group, unique } from '../../core/util.mjs'
import { L1Model, validate } from '../../core/schema.mjs'

export const scope = eachBuild('l1.scopeUncertainties',({model,context,facts}) => {
  const { home,symbols } = context
  const owners = new Set(model.entities.map(e => e.owner))
  const byTable = new Map(), databaseEntities = new Set()
  const protectedPaths = new Map()
  const byBinding = new Map(model.entities.map(e=>[e.binding,e.id]))
  const callers = group(model.calls,c=>c.to)
  function connect(fn,id) {
    if (!fn) return
    if (!protectedPaths.has(fn)) protectedPaths.set(fn,new Set())
    protectedPaths.get(fn).add(id)
  }
  for (const entity of model.entities) {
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
  const writes = group(model.accesses.filter(a=>byBinding.has(a.binding)),a=>a.binding)
  for (const [binding,accesses] of writes) {
    const reached = new Set(accesses.map(a=>a.from))
    for (const fn of reached) {
      connect(fn,byBinding.get(binding))
      for (const call of callers.get(fn) ?? []) reached.add(call.from)
    }
  }
  const imports = group(facts.imports,imp => imp.file)
  for (const u of model.uncertainties) {
    const { subject } = u
    const origin = home.get(u.site.file)
    const possible = candidateIds(facts,u)
    const targets = unique([...possible.map(id => symbols.get(id)?.file ?? id.split('#')[0]),
      ...u.evidence.candidates.map(c => c.file),subject.targetFile].filter(Boolean).map(f => home.get(f)).filter(Boolean))
    const tables = byTable.get(subject.resourceName?.toLowerCase())
    const unresolvedResource = subject.kind === 'resource' && !subject.resourceName &&
      (u.kind === 'dynamic-query' || u.kind === 'unbound-client') && byTable.size
    // A local callback in an owner module alone is not an owner boundary.
    const touched = unique(possible.flatMap(id=>[...(protectedPaths.get(id) ?? [])]))
    const ownerAccess = targets.some(t => t !== origin && (owners.has(t) || owners.has(origin))) || touched.length>0
    // An unrelated import elsewhere in the file does not bind a parameter.
    // Passing a protected target as an argument has its own escape evidence.
    const unknownDispatch = !targets.length && !subject.parameter && ['dynamic-key','dynamic-dispatch','reflection'].includes(u.kind)
    const importedOwners = unknownDispatch ? (imports.get(u.site.file) ?? []).filter(imp => !imp.typeOnly)
      .map(imp => home.get(imp.target)).filter(owner => owner !== origin && owners.has(owner)) : []
    const importsOwner = importedOwners.length > 0
    const critical = tables || unresolvedResource || ownerAccess || importsOwner
    u.scope = u.kind === 'conditional-inactive' ? 'INACTIVE_OR_UNMODELED' :
      critical ? 'CRITICAL_PROTECTED' : targets.some(t => t !== origin) ? 'CROSS_BOUNDARY' :
      u.kind === 'unmodeled-boundary' ? 'INACTIVE_OR_UNMODELED' : 'INTERNAL_CONTAINED'
    u.module = origin
    u.targetModules = unique([...targets,...importedOwners])
    u.entities = touched.length ? touched : model.entities.filter(e => tables?.has(e.id) || unresolvedResource && databaseEntities.has(e.id) ||
      u.targetModules.includes(e.owner) || (ownerAccess && origin === e.owner)).map(e=>e.id)
  }
})

export const paths = eachBuild('l1.computePaths',({model}) => {
  const possible = group(model.uncertainties.filter(u => u.action !== 'none'),u => u.enclosing)
  const outgoing = group(model.calls,c => c.from)
  for (const entity of model.entities) {
    const upstream = model.uncertainties.filter(u => u.action !== 'none' && u.entities.includes(entity.id))
    entity.uncertainFrontiers = upstream.map(u => u.id)
    entity.proofs = entity.targets.map((entry,index) => {
      const path = entity.paths[index]
      const frontiers = new Set()
      const reached = new Set([entry])
      for (const id of reached) {
        for (const hit of possible.get(id) ?? []) frontiers.add(hit.id)
        for (const step of outgoing.get(id) ?? []) reached.add(step.to)
      }
      for (const u of upstream) if (u.targetModules.includes(entity.owner)) frontiers.add(u.id)
      const segments = path ? [...path.calls.map(i => model.calls[i]),model.accesses[path.write]] : []
      return { entry,provenance:segments.map(edge => edge.provenance),
        uncertainFrontier:frontiers.size > 0,uncertainFrontiers:[...frontiers] }
    })
  }
})

export const evaluate = eachBuild('l1.evalUncertaintyPolicy',({model,context}) => {
  const { policy,report } = context
  model.uncertaintyPolicy = { ...defaults,...policy.uncertainty }
  for (const u of model.uncertainties) {
    if (['resolved','dismissed'].includes(u.status)) { u.action = 'none'; continue }
    u.action = u.status === 'confirmed-risk' ? 'block' : model.uncertaintyPolicy[u.scope]
    if (u.status === 'escalated' && u.action === 'warn') u.action = 'review'
    report(u.status === 'confirmed-risk' ? 'CONFIRMED_RISK' : 'UNCERTAINTY',u.site,u.reason.summary,
      { uncertaintyId:u.id,action:u.action,scope:u.scope,status:u.status,provenance:u.resolution?.provenance.actor ?? 'static' })
  }
})

export const seal = eachBuild('l1.sealModel',({model}) => {
  model.diagnostics.sort(bySite)
  model.verdict = model.diagnostics.some(d => d.action === 'block') ? 'blocked' :
    model.diagnostics.some(d => d.action === 'review') ? 'review' : 'pass'
  validate(L1Model,model,'L1 model','INVALID_MODEL')
})
