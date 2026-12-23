import path from 'node:path'
import { defineOp } from '../../core/op.mjs'
import { integer, list, object, record, Resolution, string, Uncertainty, validate } from '../../core/schema.mjs'
import { limits, readSetting, resolutionsFile } from '../../core/snapshot.mjs'
import { claimDigest, driftReason, supplied, targets } from '../../core/overlay.mjs'
import { checkApproval, checkCompletion, requireReviewer } from '../../core/approval.mjs'
import { businessInputs, checkBusinessRecord, reviewed } from '../../core/business.mjs'
import { withReview } from '../../core/review-files.mjs'
import { ensure, strictJSON } from '../../core/util.mjs'

// The public IR permits annotations. An imported decision is a write, so accept
// only the fields emitted by resolutions export, never history or override flags.
const fields = Resolution.properties
const rowSchema = object({
  ...fields, uncertaintyId:Uncertainty.properties.id,provenance:{...fields.provenance,additionalProperties:false},
  previousStatus:fields.status, staleReason:string
},Resolution.required)
const archive = object({schema:{const:3},resolutions:list(rowSchema)},['schema','resolutions'])
const check = (ok,message) => ensure(ok,'INVALID_RESOLUTION',message)

// Detect accidental edits to the decision itself, including its status,
// provenance and access kind. This is not authentication of its author.
function checkClaim(row) {
  check(row.claimDigest && row.claimDigest===claimDigest(row),
    'Missing or mismatched claim digest for ' + row.uncertaintyId + '. Re-export from the trusted original state.')
}

function readArchive(root,file,ref) {
  // Export returns an absolute path. Convert its canonical form back to a
  // project-relative path without erasing traversal or resolving symlinks.
  if (path.isAbsolute(file)) {
    check(path.normalize(file)===file,'Expected a canonical resolutions path')
    file = path.relative(root,file).split(path.sep).join('/')
  }
  let text
  try { text = readSetting(root,file,limits.resolutions,ref) }
  catch (error) { check(false,error.message) }
  check(text != null,'Missing resolutions file: ' + file)
  return validate(archive,strictJSON(text,file),file,'INVALID_RESOLUTION').resolutions
}

export const importResolutions = defineOp({
  id:'uncertainty.importResolutions',mode:'write',inputSchema:object({file:string,ref:string,generationId:integer}),outputSchema:record,
  execute({file=resolutionsFile,ref,generationId},{store,root,actor}) {
    const latest = store.latest()
    ensure(latest.generationId,'NO_GENERATION','Run sync before importing resolutions')
    ensure(!generationId || generationId===latest.generationId,'GENERATION_CHANGED','The inspected generation has changed')
    const existing = new Map(store.resolutions().map(row=>[row.uncertaintyId,row]))
    const seen = new Set(), pending = new Map(), imported = [], unchanged = [], skippedStale = []
    for (const row of readArchive(root,file,ref)) {
      const {uncertaintyId:id,status,provenance} = row
      check(!seen.has(id),'Duplicate resolution ' + id)
      seen.add(id)
      if (status==='stale') {
        checkClaim(row)
        skippedStale.push(id)
        continue
      }
      check(status!=='pending' && !row.previousStatus && !row.staleReason,'Inactive resolution ' + id)
      check(Number.isFinite(Date.parse(provenance.updatedAt)) && new Date(provenance.updatedAt).toISOString()===provenance.updatedAt,
        'Invalid decision timestamp for ' + id)
      ensure(actor!=='ai' || provenance.actor==='ai','INVALID_ACTOR','MCP cannot import human decisions')
      const prior = existing.get(id)
      if (prior && claimDigest(prior)===claimDigest(row)) {
        checkClaim(row)
        unchanged.push(id)
        continue
      }
      requireReviewer(prior,provenance.actor,store,id)
      ensure(!prior,'RESOLUTION_CONFLICT','Refusing to replace a local decision for ' + id)
      pending.set(id,row)
    }
    // Inspect each variant once and validate against the committed facts. Never
    // refresh a stale fingerprint from today's sources during an import.
    for (const variant of store.variants()) {
      if (!pending.size) break
      const facts = store.view('facts',variant)
      let symbols, context
      for (const u of facts.uncertainties) {
        const row = pending.get(u.id)
        if (!row) continue
        symbols ??= targets(facts)
        const addsEdges = row.status==='resolved' || row.status==='partial'
        if (addsEdges) supplied({supplementalFacts:row.supplementalFacts},u,symbols,facts)
        else check(!Object.keys(row.supplementalFacts).length,'Unexpected supplemental facts for ' + u.id)
        check(row.status!=='partial' || row.business,'Missing business declaration for ' + u.id)
        context ??= businessInputs({reuse:true,builds:[{facts}]},store)
        if (row.business) {
          check(addsEdges,'Unexpected business declaration for ' + u.id)
          checkBusinessRecord(row,u,facts,context,symbols)
        }
        const reason = driftReason(row,u,symbols,context,facts)
        ensure((!reason || reason==='review-required') &&
          !!row.boundAstDigest===!!u.astDigest && row.boundDependencyDigest===u.dependencyDigest,
          'STALE_RESOLUTION',u.id + ': ' + (reason ?? 'missing or incompatible fingerprint'))
        checkClaim(row)
        const checked=withReview(u,context,facts,symbols,row.supplementalFacts,row.business?.evidence)
        checkApproval(checked,row.status,row.business,reviewed(context,u,facts.variant),row.supplementalFacts,row.provenance.actor)
        checkCompletion(checked,row.status,row.supplementalFacts,symbols,
          {actor:row.provenance.actor,business:row.business,facts})
        pending.delete(u.id)
        imported.push(row)
      }
    }
    ensure(!pending.size,'NO_UNCERTAINTY','Unknown uncertainty ' + pending.keys().next().value)
    for (const row of imported) store.resolution(row)
    return {change:{file,...(ref && {ref}),imported:imported.map(r=>r.uncertaintyId),unchanged,skippedStale}}
  }
})
