import { structuredPatch } from 'diff'
import { compile } from './model.mjs'
import { reviewExtractor, extract } from './facts.mjs'
import { config, hash, analysisFile } from './snapshot.mjs'
import { seal } from './verdict.mjs'
import { affectedFiles } from './graph.mjs'
import { policyDiff } from './policy-diff.mjs'
export { verdict } from './verdict.mjs'

function patch(file, before = '', after = '') {
  // Deterministic work bound. Never turn a budget overrun into "no changes".
  // Analysis and stable locations always use the full source on both sides.
  const total=before.length+after.length
  const changes=total>2*1024*1024 ? undefined :
    structuredPatch(file,file,before,after,'','',{context:3,maxEditLength:2000})
  return changes ? {hunks:changes.hunks} :
    {hunks:[],omitted:true,beforeHash:hash(before),afterHash:hash(after)}
}

export function review(base, head, { incremental = true, onGroup } = {}) {
  if(JSON.stringify(base.sourceRoots)!==JSON.stringify(head.sourceRoots)) throw Error('Source scope changed between snapshots')
  const facts = incremental ? reviewExtractor(onGroup) : extract
  const prior = compile(base, facts(base.sources,base.analysis,base.sourceRoots))
  // Both code snapshots are judged under exactly the same trusted policy.
  const trustedFacts=facts(head.sources,base.analysis,base.sourceRoots)
  const model = compile({ ...head, policy: base.policy, guide: base.guide, analysis: base.analysis,
    tests:base.tests },trustedFacts,prior)
  const byId = new Set(model.diagnostics.map(d => d.id))
  const old = new Set(prior.diagnostics.map(d => d.id))
  const added = model.diagnostics.filter(d => !old.has(d.id))
  const retained = model.diagnostics.filter(d => old.has(d.id))
  const fixed = prior.diagnostics.filter(d => !byId.has(d.id))
  const analysisChanged=base.analysis!==head.analysis
  const tests=[...new Set([...Object.keys(base.tests??{}),...Object.keys(head.tests??{})])].sort()
    .filter(file=>base.tests?.[file]!==head.tests?.[file])
  const changed = base.policy !== head.policy || analysisChanged || tests.length>0
  const policy = { changed, requiresApproval: changed, baseHash: prior.policyHash }
  if (changed) {
    policy.proposedHash = head.policy === undefined ? null : hash(head.policy)
    Object.assign(policy, patch(config, base.policy, head.policy))
    if(tests.length) policy.tests=tests.map(file=>({file,...patch(file,base.tests?.[file],head.tests?.[file])}))
    if (analysisChanged) policy.analysis={file:analysisFile,
      baseHash:base.analysis===undefined?null:hash(base.analysis),
      proposedHash:head.analysis===undefined?null:hash(head.analysis),
      ...patch(analysisFile,base.analysis,head.analysis)}
    // A candidate analysis is informative only. It cannot downgrade the trusted verdict.
    let candidateFacts=trustedFacts,proposal
    try {
      if(analysisChanged) candidateFacts=facts(head.sources,head.analysis,base.sourceRoots)
      proposal=compile(head, candidateFacts)
      policy.candidate = proposal.diagnostics
      if(proposal.contracts)policy.contracts=proposal.contracts
      if(proposal.contracts&&proposal.variants)
        policy.contractVariants=proposal.variants.map(({variant,contracts})=>({variant,contracts}))
    } catch (e) {
      policy.error = e.message
      policy.errorFile = analysisChanged && candidateFacts===trustedFacts ? analysisFile : config
    }
    policy.effects=policyDiff(base,head,model,proposal,policy)
  }
  const files = [...new Set([...Object.keys(base.sources), ...Object.keys(head.sources)])].sort()
  const patches = files.filter(file => base.sources[file] !== head.sources[file])
    .map(file => ({ file, ...patch(file, base.sources[file], head.sources[file]) }))
  const changedFiles=patches.map(p=>p.file)
  const impact=[model,...model.variants??[]].map((view,i)=>{
    const previous=i?prior.variants[i-1]:prior
    return {variant:view.variant,before:affectedFiles(previous,changedFiles,base.sources),
      after:affectedFiles(view,changedFiles,head.sources)}
  })
  model.pr = { base: base.revision ?? base.digest, head: head.revision ?? head.digest,
    policy, added, retained, fixed, patches,impact }
  return seal(model)
}
