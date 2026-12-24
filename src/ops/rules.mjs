import { matches, moduleFor } from '../policy.mjs'
import { accepted } from '../facts.mjs'
import { binding } from '../tasks.mjs'

const gap = (reason,file) => ({reason,...(file && {file})})
const verdict = {TRUE:'pass',FALSE:'blocked',UNKNOWN:'review'}
const truth = (witnesses,gaps) => witnesses.length ? 'FALSE' : gaps.length ? 'UNKNOWN' : 'TRUE'

function domain(db,head,pattern,except = []) {
  const gaps = [], files = new Set()
  for (const {file,lang,issue} of db.prepare('SELECT file,lang,issue FROM files ORDER BY file').iterate()) {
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

function base(ruleId,kind,scope,missing) {
  return {ruleId,kind,scope,variant:'default',witnesses:[],gaps:missing.map(v=>gap('missing-variant:'+v))}
}

function imports(db,head,id,spec,missing) {
  const row = base(id,'forbidImports',spec,missing)
  const {files,gaps} = domain(db,head,spec.from,spec.except)
  row.gaps.push(...gaps)
  const builtin = spec.to.startsWith('node:')
  if (!builtin && !db.prepare("SELECT file FROM files WHERE issue IS NULL ORDER BY file").all().some(f=>matches(f.file,spec.to))) {
    row.gaps.push(gap('empty-target'))
  }
  for (const r of db.prepare('SELECT file,data FROM links ORDER BY file,pos').iterate()) {
    if (!files.has(r.file)) continue
    const e = JSON.parse(r.data)
    if (e.target) {
      if (matches(e.target,spec.to)) row.witnesses.push(e)
    } else if (!builtin || !e.request || e.request === spec.to) {
      row.gaps.push({reason:e.gap,file:r.file,span:e.span,request:e.request})
    }
  }
  row.staticTruth = truth(row.witnesses,row.gaps)
  return row
}

function writes(db,head,policy,rule,missing,facts) {
  const row = base(rule.id,rule.kind,{domain:policy.domain,entity:rule.entity},missing)
  const b = binding(db,policy,rule)
  const {files,gaps} = domain(db,head,policy.domain)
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
  return row
}

export function evaluate({db,head,policy}) {
  const missing = policy.requiredVariants.filter(v=>v!=='default')
  const facts = accepted(db)
  const rules = [
    ...Object.entries(policy.forbidImports).map(([id,spec])=>imports(db,head,id,spec,missing)),
    ...policy.rules.map(r=>writes(db,head,policy,r,missing,facts))
  ].sort((a,b)=>a.ruleId<b.ruleId ? -1:1)
  for (const row of rules) {
    row.truth = truth(row.witnesses,row.gaps)
    row.verdict = verdict[row.truth]
  }
  const gaps = rules.length ? [] : [gap(head.policyHash ? 'no-rules':'no-trusted-policy')]
  const combined = rules.some(r=>r.truth==='FALSE') ? 'FALSE' :
    rules.length && rules.every(r=>r.truth==='TRUE') ? 'TRUE':'UNKNOWN'
  return {truth:combined,verdict:verdict[combined],rules,gaps}
}
