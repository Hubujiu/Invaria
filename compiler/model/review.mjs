import { unique } from '../core/util.mjs'
import { driftReason } from '../core/overlay.mjs'
import { businessContext } from '../core/business.mjs'

const severity = {none:0,warn:1,review:2,block:3}
const summary = u => ({id:u.id,site:u.site,scope:u.scope,kind:u.kind,status:u.status,action:u.action,
  enclosing:u.enclosing,reason:u.reason.summary})
const indexed = rows => new Map(rows.map(row=>[row.id,row]))
const violations = p => indexed((p?.diagnostics??[]).filter(d=>d.rule!=='UNCERTAINTY'))
const verdict = builds => builds.some(p=>p.verdict==='blocked')?'blocked':builds.some(p=>p.verdict==='review')?'review':'pass'

export function reviewDiff(base,head) {
  const rows = { violationsAdded:[],violationsRemoved:[],uncertaintiesAdded:[],uncertaintiesResolved:[],
    uncertaintiesEscalated:[],resolutionsBecameStale:[] }
  const before = new Map(base.projections.map(p=>[p.variant,p]))
  const after = new Map(head.projections.map(p=>[p.variant,p]))
  let baseBusiness = base.business, headBusiness = head.business
  for (const variant of unique([...before.keys(),...after.keys()])) {
    const a = before.get(variant), b = after.get(variant)
    const old = violations(a), now = violations(b)
    for (const [id,item] of now) if (!old.has(id)) rows.violationsAdded.push({variant,...item})
    for (const [id,item] of old) if (!now.has(id)) rows.violationsRemoved.push({variant,...item})
    const prior = indexed(a?.uncertainties ?? []), current = indexed(b?.uncertainties ?? [])
    let baseSymbols, headSymbols
    for (const [id,u] of prior) if (!current.has(id))
      rows.uncertaintiesResolved.push({variant,...summary(u),resolution:'removed-from-source'})
    for (const [id,u] of current) {
      const prev = prior.get(id), item = {variant,...summary(u)}
      if (!prev) rows.uncertaintiesAdded.push(item)
      // A watcher may have persisted 'stale' before this comparison. Test
      // the original binding against each side without reviving the decision.
      if (u.status==='stale' && prev) {
        baseSymbols ??= indexed(a.symbols)
        headSymbols ??= indexed(b.symbols)
        if (u.resolution.business) {
          baseBusiness ??= businessContext(base.bindingsText,base.hashes)
          headBusiness ??= businessContext(head.bindingsText,head.hashes)
        }
        const reason = driftReason(u.resolution,u,headSymbols,headBusiness,b)
        if (reason && !driftReason(u.resolution,prev,baseSymbols,baseBusiness,a))
          rows.resolutionsBecameStale.push({...item,reason})
      }
      else if (prev && (severity[u.action] > severity[prev.action] || u.status==='escalated' && prev.status!=='escalated'))
        rows.uncertaintiesEscalated.push({...item,fromScope:prev.scope,fromAction:prev.action})
      else if (prev && u.action==='none' && prev.action!=='none')
        rows.uncertaintiesResolved.push({...item,resolution:u.status})
    }
  }
  const files = {added:[],removed:[],modified:[]}
  for (const file of unique([...Object.keys(base.hashes),...Object.keys(head.hashes)])) {
    if (!base.hashes[file]) files.added.push(file)
    else if (!head.hashes[file]) files.removed.push(file)
    else if (base.hashes[file]!==head.hashes[file]) files.modified.push(file)
  }
  // Configuration changes have their own approval path. Neither the
  // declarations nor the exported decisions are application source files.
  const bindings = base.bindingsSha || head.bindingsSha
  const resolutions = base.resolutionsSha || head.resolutionsSha
  const describe = side => ({revision:side.revision ?? 'WORKTREE',snapshotSha:side.snapshotSha,
    policySha:side.policySha,analysisSha:side.analysisSha,
    ...(bindings && {bindingsSha:side.bindingsSha}),...(resolutions && {resolutionsSha:side.resolutionsSha}),
    verdict:verdict(side.projections),variants:side.projections.map(p=>p.variant),
    reasoning:side.projections.map(({variant,reasoning})=>({variant,truth:reasoning.truth,
      staticTruth:reasoning.staticTruth,summary:reasoning.summary}))})
  const changed = base.policySha!==head.policySha, analysisChanged = base.analysisSha!==head.analysisSha
  const bindingsChanged = base.bindingsSha!==head.bindingsSha
  const resolutionsChanged = base.resolutionsSha!==head.resolutionsSha
  const policy = {changed,analysisChanged,...(bindings && {bindingsChanged}),...(resolutions && {resolutionsChanged}),
    requiresApproval:changed || analysisChanged || bindingsChanged || resolutionsChanged}
  const candidate = describe(head)
  return {schema:3,base:describe(base),head:candidate,policy,files,...rows,
    verdict:policy.requiresApproval && candidate.verdict==='pass' ? 'review' : candidate.verdict}
}
