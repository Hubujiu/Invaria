import { stage } from '../../core/stage.mjs'
import { record, object, string } from '../../core/schema.mjs'
import { reviewDiff } from '../../model/review.mjs'

const side = work => ({hashes:work.hashes,snapshotSha:work.snapshotSha,revision:work.revision,
  policySha:work.policySha,analysisSha:work.analysisSha,
  business:work.business,bindingsText:work.bindingsText,bindingsSha:work.bindingsSha,resolutionsSha:work.resolutionsSha,
  projections:work.builds.map(b=>b.projection)})

// Both sides use the same policy, plugin registry and decision snapshot.
// No PR revision replaces the current workspace generation.
export const remember = stage('l3.retainBase',(work,{args})=>({
  base:side(work),baseProfile:work.profile,...(args.out && {baseSources:work.sources})
}),{outputSchema:record})
export const compare = stage('l3.deriveReviewDiff',work=>{
  work.review = reviewDiff(work.base,side(work))
  return work
})
export const result = stage('l3.reviewSummary',(work,{store})=>({
  verdict:work.review.verdict,review:work.review,policySource:store.policy()?'internal':'inferred',
  ...(work.artifacts && {artifacts:work.artifacts})
}),{outputSchema:object({verdict:string,review:record,policySource:string},['verdict','review','policySource'],true)})
