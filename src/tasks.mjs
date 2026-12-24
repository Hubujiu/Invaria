import { ensure, hash } from './util.mjs'
import { matches, moduleFor } from './policy.mjs'
import { symbolsFor, sourceFor, within } from './index/query.mjs'

export function binding(db, policy, rule) {
  const entity = Object.hasOwn(policy.entities,rule.entity) && policy.entities[rule.entity]
  if (!entity || !Object.hasOwn(policy.modules,entity.owner)) return null
  const [file,name] = entity.binding.split('#')
  const candidates = symbolsFor(db,file).filter(s=>[...s.owner,s.name].join('.') === name)
  if (candidates.length !== 1 || candidates[0].ambiguous) return null
  return {entity,target:candidates[0]}
}

function proofFor(db, site, subject, target, parents, links) {
  const src = sourceFor(db,subject.file), dst = sourceFor(db,target.file)
  return [
    src.quote(site[0],site.slice(1)),src.quote('subject',subject.span),
    ...parents.map(s=>src.quote('enclosing',s.span)),
    ...links.map(r=>src.quote('import',JSON.parse(r.data).span)),
    dst.quote('target',target.span)
  ]
}

// Questions are selected from syntax. No method name, ORM or call pattern is
// interpreted as a write. Out-of-scope and indirect paths remain open.
export function *tasks(db,policy) {
  for (const rule of policy.rules.toSorted((a,b)=>a.id<b.id?-1:1)) {
    const b = binding(db,policy,rule)
    if (!b) continue
    const {entity,target} = b
    const incoming = db.prepare(`SELECT file,data FROM links WHERE target=? AND gap IS NULL ORDER BY file,pos`)
      .all(target.file).filter(r=>JSON.parse(r.data).kind === 'import')
    const byFile = Map.groupBy(incoming,r=>r.file)
    if (!byFile.has(target.file)) byFile.set(target.file,[])
    for (const [file,links] of byFile) {
      if (!matches(file,policy.domain)) continue
      const module = moduleFor(policy,file)
      if (!module || module === entity.owner) continue
      const symbols = symbolsFor(db,file)
      const src = sourceFor(db,file)
      const order = new Map()
      for (const site of src.anchors) {
        if (!['call','assignment','delete'].includes(site[0])) continue
        const parents = symbols.filter(s=>within(site.slice(1),s.span))
        const subject = parents.pop()
        if (!subject || subject.kind !== 'function' || parents.some(s=>s.ambiguous) || subject.ambiguous) continue
        const index = order.get(subject.id) ?? 0
        order.set(subject.id,index+1)
        const id = 't_'+hash(JSON.stringify([rule.id,rule.entity,subject.id,subject.syntax,target.id,target.syntax,
          module,entity.owner,index,site[0]]),'base64url')
        const task = {id,rule:rule.id,entity:rule.entity,module,owner:entity.owner,file,
          name:[...subject.owner,subject.name].join('.'),subject:subject.id,target:target.id,site}
        const proof = ()=>proofFor(db,site,subject,target,parents,links)
        const dependencies = ()=>[...new Set(['policy','profile','config','unknown-syntax',
          ...[subject,target,...parents].flatMap(s=>['file:'+s.file,'name:'+s.name,'resolution:'+s.file,
            'signature:'+s.id,'body:'+s.id])])].sort()
        yield {task,proof,dependencies}
      }
    }
  }
}

export function selectTask(db,policy,id) {
  const matches = [...tasks(db,policy)].filter(r=>r.task.id === id)
  ensure(matches.length === 1,'INVALID_TASK','Unknown or ambiguous task. Use queue.')
  return matches[0]
}

export function queue(db,policy,{limit=10,offset=0,path}) {
  const status = new Map(db.prepare(`SELECT task,review FROM claims
    WHERE applicability='current' AND review IN ('proposed','confirmed') ORDER BY id`).all().map(r=>[r.task,r.review]))
  const rows = []
  for (const {task} of tasks(db,policy)) {
    if (path && path !== task.file && !task.file.startsWith(path+'/')) continue
    rows.push({...task,status:status.get(task.id) ?? 'open'})
  }
  const next = offset+limit
  return {items:rows.slice(offset,next),total:rows.length,...(next<rows.length && {nextOffset:next}),
    coverage:'open',scope:'Direct import or same file, named functions only. Empty queue cannot prove absence.'}
}

export function detail(db,policy,id) {
  const {task,proof,dependencies} = selectTask(db,policy,id)
  const evidence = proof()
  return {task,question:'Does this operation directly request a write to this resource? State when, why and what remains unknown.',
    coverage:'witness',dependencies:dependencies(),template:{schema:1,task:id,predicate:'write',variant:'default',
      subject:task.subject,target:task.target,condition:'',reason:'',evidence}}
}
