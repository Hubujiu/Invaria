import { matches, moduleFor } from '../policy.mjs'
import { accepted } from '../facts.mjs'
import { binding } from '../tasks.mjs'
import { builtin, cyclicEdges, defined, endpoints, structure, variants } from '../architecture.mjs'

const gap = (reason,file) => ({reason,...(file && {file})})
const verdict = {TRUE:'pass',FALSE:'blocked',UNKNOWN:'review'}
const truth = (witnesses,gaps) => witnesses.length ? 'FALSE' : gaps.length ? 'UNKNOWN' : 'TRUE'
const linkGap = ({gap:reason,file,span,request,candidates})=>({reason,file,span,request,...(candidates && {candidates})})

function domain(index,head,pattern,except = []) {
  const gaps = [], files = new Set()
  for (const {file,lang,issue} of index.files.values()) {
    if (!matches(file,pattern) || except.includes(file) || issue === 'deleted') continue
    // Metadata can be navigated but cannot satisfy a nonempty code scope.
    if (!lang && issue === 'unsupported' && /\.(?:md|txt|rst|json|ya?ml|toml|lock)$/i.test(file)) continue
    if (issue) gaps.push(gap(issue,file))
    else files.add(file)
  }
  for (const item of head.ignored) {
    if (matches(item.path,pattern) || item.path.endsWith('/') && pattern.startsWith(item.path)) gaps.push(gap(item.reason,item.path))
  }
  if (!files.size) gaps.push(gap('empty-scope'))
  return {files,gaps}
}

function imports(index,head,spec,row) {
  const {files,gaps} = domain(index,head,spec.from,spec.except)
  row.gaps.push(...gaps)
  const toNode = spec.to?.startsWith('node:')
  if (spec.to && !toNode && ![...index.files.values()].some(f=>
    (!f.issue || f.issue==='unsupported' && f.file.endsWith('.json')) && matches(f.file,spec.to))) {
    row.gaps.push(gap('empty-target'))
  }
  for (const e of index.links) {
    if (!files.has(e.file)) continue
    if (e.target) {
      const {to}=endpoints(e)
      if (spec.allow ? !spec.allow.some(p=>matches(to,p)) : matches(to,spec.to)) row.witnesses.push(e)
    } else if (!toNode || !e.request || e.request === spec.to || 'node:'+e.request===spec.to) {
      row.gaps.push(linkGap(e))
    }
  }
}

function modules({policy,head},index,r,row) {
  const {files,gaps} = domain(index,head,policy.domain)
  const assignment = new Map(), present = new Set(), levels = new Map()
  // A directional ban does not depend on syntax inside a disjoint
  // third module. Unknown assignments still belong to the comparison.
  const relevant = file=>{
    if (r.kind!=='forbidDependency' || !file) return true
    const name=moduleFor(policy,file)
    return !name || name===r.from || name===r.to
  }
  row.gaps.push(...gaps.filter(g=>relevant(g.file)))
  r.order?.forEach((layer,i)=>layer.forEach(name=>levels.set(name,i)))
  for (const file of files) {
    const name = moduleFor(policy,file)
    if (!name) row.gaps.push(gap('unassigned-or-overlapping',file))
    else {
      assignment.set(file,name)
      present.add(name)
      if (r.order && !levels.has(name)) row.gaps.push(gap('unassigned-layer',file))
    }
  }
  // Literal JSON imports can target private module data even though JSON
  // alone cannot make an otherwise empty source domain pass.
  for (const e of index.links) {
    if (e.basis!=='metadata' || !matches(e.target,policy.domain) || assignment.has(e.target)) continue
    const name = moduleFor(policy,e.target)
    if (name) assignment.set(e.target,name)
    else row.gaps.push(gap('unassigned-or-overlapping',e.target))
  }
  const expected = r.order?.flat() ?? (r.module ? [r.module] : r.from ? [r.from,r.to] : Object.keys(policy.modules).sort())
  for (const module of expected) if (!present.has(module)) row.gaps.push({reason:'empty-module',module})
  if (['noCycles','entrypoints'].includes(r.kind) && present.size<2) row.gaps.push(gap('empty-comparison'))
  for (const file of r.paths ?? []) {
    if (assignment.get(file)!==r.module) row.gaps.push(gap('missing-entrypoint',file))
  }
  const edges = []
  for (const e of index.links) {
    const sourceModule = assignment.get(e.file)
    if (!sourceModule || r.from && sourceModule!==r.from || r.module===sourceModule) continue
    if (e.gap) { row.gaps.push(linkGap(e)); continue }
    if (builtin(e)) continue
    const targetModule = assignment.get(e.target)
    if (!targetModule || targetModule===sourceModule) continue
    const edge = {...e,sourceModule,targetModule}
    const distance = levels.get(sourceModule)-levels.get(targetModule)
    if (r.kind==='noCycles') edges.push(edge)
    else if (r.kind==='forbidDependency' && r.to===targetModule ||
        r.kind==='entrypoints' && r.module===targetModule && !r.paths.includes(e.target) ||
        r.kind==='layers' && (distance<0 || r.adjacent && distance>1)) row.witnesses.push(edge)
  }
  if (edges.length) row.witnesses = cyclicEdges(edges)
}

function writes({db,head,policy},index,rule,row,facts) {
  const b = binding(db,policy,rule)
  const {files,gaps} = domain(index,head,policy.domain)
  row.gaps.push(...gaps)
  if (!b) row.gaps.push(gap('missing-or-ambiguous-binding'))
  else {
    const {entity,target} = b
    row.scope.owner=entity.owner
    row.scope.binding=entity.binding
    if (!files.has(target.file)) row.gaps.push(gap('binding-outside-domain',target.file))
    let outside = 0
    for (const file of files) {
      const name = moduleFor(policy,file)
      if (!name) row.gaps.push(gap('unassigned-or-overlapping',file))
      else if (name !== entity.owner) outside++
    }
    // A local counterexample can refute a universal rule. Even a completely
    // reviewed queue cannot prove absence on other paths.
    if (outside) row.gaps.push({reason:'unanalysed-implementation',files:outside})
    for (const fact of facts) {
      if (fact.predicate!=='write' || fact.target!==target.id) continue
      if (fact.schema===1 && (fact.rule!==rule.id || fact.entity!==rule.entity)) continue
      const site = fact.evidence[0], module = moduleFor(policy,site.file)
      if (files.has(site.file) && module && module === fact.module && module !== entity.owner) {
        row.witnesses.push({...site,claim:fact.id,module,subject:fact.subject,target:fact.target,condition:fact.condition,
          ...(fact.schema===2 && {context:fact.context,phase:fact.phase,unknowns:fact.unknowns,gaps:fact.gaps})})
      }
    }
  }
  row.staticTruth = truth([],row.gaps)
}

export function evaluate(session) {
  const {db,head,policy} = session
  const facts = accepted(db), rules = []
  const specs = [...Object.entries(policy.forbidImports).map(([id,s])=>({id,kind:'forbidImports',...s})),...policy.rules]
    .sort((a,b)=>a.id<b.id?-1:1)
  const requiredVariants = variants(policy)
  for (const variant of requiredVariants) {
    const index = defined(policy,variant) && specs.length && structure(db,policy,variant)
    for (const rule of specs) {
      const {id:ruleId,kind,...params} = rule
      const scope = kind.endsWith('Imports') ? params : {domain:policy.domain,...params}
      const row = {ruleId,kind,scope,variant,proposition:'compliance',witnesses:[],gaps:[]}
      if (!index) row.gaps.push(gap('missing-variant:'+variant))
      else if (kind.endsWith('Imports')) imports(index,head,rule,row)
      else if (kind!=='ownerWrite') modules(session,index,rule,row)
      else if (variant==='default') writes(session,index,rule,row,facts)
      else row.gaps.push(gap('unanalysed-variant:'+variant))
      row.truth = truth(row.witnesses,row.gaps)
      row.staticTruth ??= row.truth
      row.verdict = verdict[row.truth]
      rules.push(row)
    }
  }
  const gaps = rules.length ? [] : [gap(head.policyHash ? 'no-rules':'no-trusted-policy')]
  const combined = rules.some(r=>r.truth==='FALSE') ? 'FALSE' :
    rules.length && rules.every(r=>r.truth==='TRUE') ? 'TRUE':'UNKNOWN'
  return {truth:combined,verdict:verdict[combined],requiredVariants,rules,gaps}
}
