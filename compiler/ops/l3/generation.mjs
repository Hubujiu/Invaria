import { eachBuild, stage } from '../../core/stage.mjs'
import { object, choice, L3Projection, validate } from '../../core/schema.mjs'
import { deriveL3 } from '../../model/projection.mjs'

export const derive = eachBuild('l3.deriveAll',build => {
  build.projection = validate(L3Projection,deriveL3(build.model,build.facts),'L3 projection','INVALID_MODEL')
  delete build.context
})

export const commit = stage('generation.commit',(work,{store}) => {
  // Read-only comparisons also derive a safe overlay, but only a published
  // generation can withdraw an approval from the durable decision log.
  for (const row of work.expiredApprovals ?? []) {
    store.resolution(row)
    work.stale ??= []
    work.stale.push(row.uncertaintyId)
  }
  if (work.builds.length) {
    store.commitGeneration({ ...work,builds:work.builds.map(b => work.reuse ? { ...b,facts:undefined } : b) })
  }
  return work
},{mode:'write'})

export const summary = stage('l3.summary',(work,{store}) => {
  const builds = work.builds.map(({variant,model,stats,projection}) => ({
    variant, verdict:model.verdict, truth:model.reasoning.truth,staticTruth:model.reasoning.staticTruth,
    assumptions:model.reasoning.summary,calls:model.calls.length,accesses:model.accesses.length,
    uncertainties:model.uncertainties.length,diagnostics:model.diagnostics.length,
    ...(projection.coverage.bindings && {bindings:projection.coverage.bindings}),
    ...(stats && { stats:{ parsedFiles:stats.parsed.length, liftedFiles:stats.lifted.length,
      linkedKeys:stats.linked.length, ...stats } })
  }))
  const verdict = builds.some(b => b.verdict === 'blocked') ? 'blocked' :
    builds.some(b => b.verdict === 'review') ? 'review' : 'pass'
  if (work.reuse && work.change?.actor) return {change:work.change,verdict,factsSha:work.factsSha}
  return { ...store.latest(), verdict, builds,policySource:store.policy()?'internal':'inferred', ...(work.change && {change:work.change}),
    ...(work.business?.rules.size && {bindingRules:work.business.rules.size}),
    ...(work.artifacts && {artifacts:work.artifacts}),
    ...(work.diff && { diff:work.diff,stale:work.stale,archived:work.archived }) }
},{outputSchema:object({verdict:choice('pass','review','blocked')},['verdict'],true)})
