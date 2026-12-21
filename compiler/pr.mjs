import { structuredPatch } from 'diff'
import { compile } from './model.mjs'
import { policyOf } from './architecture.mjs'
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

// A proposal can reorder or replace public entries. Preserve the trusted
// history for the same named entry and build only, never by array position.
function proposalHistory(prior,base,head) {
  if(base.policy===head.policy)return prior
  const before=policyOf(base.policy,base.sourceRoots).entities
  const after=policyOf(head.policy,head.sourceRoots).entities
  function view({variant,entities}) {
    const history=[]
    for(const {id,paths} of entities)if(Object.hasOwn(after,id)) {
      const byEntry=new Map(before[id].public.map((ref,i)=>[ref,paths[i]]))
      history.push({id,paths:after[id].public.map(ref=>byEntry.get(ref))})
    }
    return {variant,entities:history}
  }
  return {...view(prior),variants:prior.variants?.map(view)}
}

// Cross-revision fingerprints deliberately ignore physical positions. Both
// views here share HEAD, so a build switch can move a finding to another
// branch or renumber identical occurrences. Match exact evidence one-to-one.
function proposalFindings(trusted,proposed) {
  if(!trusted.length || !proposed.length)return proposed
  function evidence({id,variant='default',...site}) {
    // labelAlternatives derives visibility and wording from the policy.
    // Editing those labels does not resolve an existing dynamic call.
    if(site.proof?.candidates) {
      const candidates=site.proof.candidates.map(({owner,surface,target,...location})=>location)
      site.proof={...site.proof,candidates}
      delete site.message
    }
    return hash(JSON.stringify([variant,site]))
  }
  const known=new Set(),sites=new Map()
  for(let i=trusted.length-1;i>=0;i--){
    const d=trusted[i],key=evidence(d)
    known.add(d.id)
    if(!sites.has(key))sites.set(key,[])
    sites.get(key).push(d.id)
  }
  return proposed.map(d=>{
    const shared=sites.get(evidence(d))?.pop()
    const id=shared??(known.has(d.id)?hash('proposal#'+d.id).slice(0,16):d.id)
    return id===d.id?d:{...d,id}
  })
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
    let candidateFacts=trustedFacts
    try {
      if(analysisChanged) candidateFacts=facts(head.sources,head.analysis,base.sourceRoots)
      const proposal=compile(head,candidateFacts,proposalHistory(prior,base,head))
      policy.candidate=proposalFindings(model.diagnostics,proposal.diagnostics)
      if(proposal.contracts)policy.contracts=proposal.contracts
      if(proposal.contracts&&proposal.variants)
        policy.contractVariants=proposal.variants.map(({variant,contracts})=>({variant,contracts}))
    } catch (e) {
      policy.error = e.message
      policy.errorFile = analysisChanged && candidateFacts===trustedFacts ? analysisFile : config
    }
    policy.effects=policyDiff(base,head,model,policy.candidate&&{diagnostics:policy.candidate},policy)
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
