import { eachBuild } from '../../core/stage.mjs'
import { scopeUncertainties } from '../../model/scope.mjs'
import { conclusions, pathConclusion } from '../../model/reasoning.mjs'
import { pathEdges } from '../../model/paths.mjs'
import { defaults } from '../../core/policy.mjs'
import { bySite, group } from '../../core/util.mjs'
import { L1Model, validate } from '../../core/schema.mjs'
import { admits, argumentsFor, branchIndex, visitArguments } from '../../model/branches.mjs'

export const scope = eachBuild('l1.scopeUncertainties',scopeUncertainties)

export const paths = eachBuild('l1.computePaths',({model,facts,context}) => {
  const invalid = model.diagnostics.filter(d=>['PARSE_ERROR','BINDING','ENTRY','CONTEXT_LIMIT'].includes(d.rule))
  const possible = group(model.uncertainties,u => u.enclosing)
  const outgoing = group(model.calls,c => c.from)
  const branches = branchIndex(facts.branches,model,context.symbols)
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
    if ((u.status==='escalated' || u.localReview || u.status==='stale' && u.resolution.business) && u.action==='warn')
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
