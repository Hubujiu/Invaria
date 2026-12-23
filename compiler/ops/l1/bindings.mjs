import { stage, eachBuild } from '../../core/stage.mjs'
import { record } from '../../core/schema.mjs'
import { ensure } from '../../core/util.mjs'
import { staleDecision } from '../../core/overlay.mjs'
import { assignModules, bindEntities } from '../../model/bindings.mjs'
import { protectedApprovals } from '../../model/approval.mjs'

export const reload = stage('l1.loadFacts',(input,{store}) => {
  const prior = store.latest()
  const builds = store.variants().map(variant => ({ variant,facts:store.view('facts',variant) }))
  return { ...input,...prior, builds, reuse:true }
},{inputSchema:record})

export const assign = eachBuild('l1.assignModules',(build,work,{store})=>{
  const rows = new Map(store.resolutions().map(row=>[row.uncertaintyId,row]))
  for (const id of protectedApprovals(build,work,store,rows)) {
    // Reject new claims atomically. Existing approvals can lose their
    // evidence after a source, policy or decision edit, including undo.
    const requested = work.change?.actor==='ai' && work.change.id===id ||
      Array.isArray(work.change?.imported) && work.change.imported.includes(id)
    ensure(!requested,'HUMAN_REQUIRED','A human must review '+id)
    const stale = staleDecision(rows.get(id),'review-required')
    rows.set(id,stale)
    work.expiredApprovals ??= []
    work.expiredApprovals.push(stale)
  }
  assignModules(build,work,store,rows)
})

export const bind = eachBuild('l1.bindEntities',bindEntities)
