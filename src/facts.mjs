import { isDeepStrictEqual } from 'node:util'
import { ensure, hash } from './util.mjs'
import { reviewFor, verifyAttestation } from './policy.mjs'
import { tasks, questions, activity } from './tasks.mjs'
import { validateExtent } from './obligations.mjs'
import { validateNotes, validateVote } from './knowledge.mjs'

export function claimId(author,view,data,evidence) {
  const proof = evidence.map(({role,file,sha,span,bytes,digest})=>({role,file,sha,span,bytes,digest}))
  return 'c_'+hash(JSON.stringify([author,view,data,proof]),'base64url')
}

export function append(db,head,kind,id,payload,request=null) {
  head.k++
  const data = JSON.stringify(payload)
  head.chain = hash(JSON.stringify([head.chain,head.k,head.g,kind,id,data,request]))
  db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?)').run(head.k,head.g,kind,id,request,data,head.chain)
}

export function describeFact(row,item) {
  const {task} = row
  const {evidence,...raw} = item
  if (!row.q) return {...raw,rule:task.rule,entity:task.entity,module:task.module,owner:task.owner}
  return {...raw,question:task.key,origin:task.origin,phase:task.phase,module:task.module,
    from:row.q.from,to:row.q.to,gaps:row.gaps(),...(raw.notes && {prompt:row.q.question}),
    ...(row.q.exclusive && {exclusive:row.q.exclusive}),...(task.effect && {effect:task.effect})}
}

export function dependencyKeys(row,item) {
  return [...row.dependencies(),...(item.requires ?? []).map(id=>'claim:'+id)].sort()
}

export function decodeClaim(row) {
  const submission = JSON.parse(row.submission)
  const current = row.applicability==='current'
  const coverage = submission.extent ?? 'witness'
  return {id:row.id,task:row.task,author:row.author,reviewer:row.reviewer,review:row.review,
    applicability:row.applicability,evidenceStatus:current ? 'valid':'stale',coverage,
    active:current && row.review==='confirmed' && coverage!=='partial',reasons:JSON.parse(row.reasons),
    ...submission,evidence:JSON.parse(row.proof)}
}

export function accepted(db) {
  return db.prepare("SELECT * FROM claims WHERE review='confirmed' AND applicability='current' ORDER BY id")
    .all().map(decodeClaim).filter(r=>r.active)
}

// Walk backwards through proof dependencies, once per affected revision.
// Keep the shortest observed reason chain even when the source comes back.
export function invalidate(db,head,seeds) {
  const todo = [...seeds]
  const stale = db.prepare("UPDATE claims SET applicability='stale',reasons=? WHERE id=? AND applicability='current'")
  const children = db.prepare(`SELECT d.id FROM dependencies d JOIN claims c ON c.id=d.id
    WHERE key=? AND c.applicability='current' ORDER BY d.id`)
  for (const [id,reasons] of todo) {
    const key = 'claim:'+id
    for (const child of children.all(key)) {
      const why = [key,...reasons]
      if (!stale.run(JSON.stringify(why),child.id).changes) continue
      append(db,head,'stale',child.id,{reasons:why})
      todo.push([child.id,why])
    }
  }
  return todo.length-seeds.length
}

export function refreshClaims(db,head,staged,policy) {
  const changed = db.prepare('SELECT 1 FROM changes WHERE g=? AND key=?')
  if (changed.get(head.g,'policy') && db.prepare("SELECT 1 FROM events WHERE kind GLOB 'task-*'").get()) {
    append(db,head,'task-reset',null,{reason:'policy'})
  }
  if (db.prepare("SELECT 1 FROM events WHERE kind IN ('task-take','task-abstain')").get()) {
    const work = activity(db)
    const live = new Set(Array.from(tasks(db,policy,work),r=>r.task.id))
    for (const task of work.states.keys()) {
      if (!live.has(task)) append(db,head,'task-retired',null,{task})
    }
  }
  const affected = db.prepare(`SELECT d.id,d.key FROM dependencies d JOIN changes x ON x.key=d.key
    JOIN claims c ON c.id=d.id WHERE x.g=? AND c.applicability='current' ORDER BY d.id,d.key`).all(head.g)
  const groups = Map.groupBy(affected,row=>row.id)
  const expire = db.prepare("UPDATE claims SET applicability='stale',reasons=? WHERE id=?")
  const relocate = db.prepare('UPDATE claims SET proof=? WHERE id=?')
  const seeds = []
  let current
  for (const row of db.prepare("SELECT * FROM claims WHERE applicability='current' ORDER BY id").all()) {
    const reasons = (groups.get(row.id) ?? []).map(r=>r.key)
    if (!reasons.length && JSON.parse(row.proof).some(e=>staged.has(e.file))) {
      current ??= Map.groupBy(tasks(db,policy),r=>r.task.id)
      const hits = current.get(row.task)
      if (hits?.length===1) {
        const proof = hits[0].proof(JSON.parse(row.submission).site)
        if (!isDeepStrictEqual(JSON.parse(row.proof),proof)) {
          relocate.run(JSON.stringify(proof),row.id)
          append(db,head,'relocated',row.id,{proof})
        }
      } else reasons.push('ambiguous-or-missing')
    }
    if (reasons.length) {
      expire.run(JSON.stringify(reasons),row.id)
      append(db,head,'stale',row.id,{reasons})
      seeds.push([row.id,reasons])
    }
  }
  return seeds.length+invalidate(db,head,seeds)
}

const valid = ok=>ensure(ok,'INVALID_HISTORY','Inconsistent knowledge journal. No verdict was issued.')

// The private state directory remains a trust boundary. Rebuild review state
// from the journal, never from a caller's claimed role or an approval count.
function journal(db,head,policy) {
  let chain = null, count = 0
  const origins = new Map()
  const first = db.prepare("SELECT coalesce(max(k),0) AS k FROM events WHERE kind='task-reset'").get().k
  for (const r of db.prepare('SELECT * FROM events ORDER BY k').iterate()) {
    chain = hash(JSON.stringify([chain,r.k,r.g,r.kind,r.id,r.payload,r.request]))
    valid(r.k===++count && r.chain===chain)
    const payload = JSON.parse(r.payload)
    if (r.kind.startsWith('task-')) {
      if (r.k>first && r.kind!=='task-retired') {
        valid(payload.signed.action.kind===r.kind)
        verifyAttestation(policy,payload.signed,'analyst')
      }
      continue
    }
    if (r.kind==='submit') {
      valid(payload.ids.length===payload.signed.action.batch.length)
      payload.ids.forEach((id,index)=>{
        valid(!origins.has(id))
        origins.set(id,{signed:payload.signed,index,decisions:[],stale:false})
      })
    } else {
      const record = origins.get(r.id)
      valid(record && !record.stale)
      if (r.kind==='stale') record.stale=true
      else if (r.kind!=='relocated') record.decisions.push({kind:r.kind,signed:payload.signed})
    }
  }
  valid(chain===head.chain && count===head.k)
  return origins
}

const decisions = {reject:'rejected',revoke:'revoked',return:'returned',dispute:'disputed'}
export function reviewState(policy,fact,events) {
  const gate = reviewFor(policy,fact)
  const votes = new Set()
  let state='proposed', reviewer=null
  for (const {kind,signed} of events) {
    if (kind==='conflict') {
      valid(state==='confirmed')
      state='disputed'
      continue
    }
    valid(signed && signed.action.id===fact.id && signed.action.kind===kind && signed.actor!==fact.author)
    verifyAttestation(policy,signed,gate.role)
    reviewer=signed.actor
    if (kind==='approve') {
      validateVote(fact,signed.action)
      valid(state==='proposed' && !votes.has(reviewer))
      votes.add(reviewer)
      if (votes.size===gate.count) state='confirmed'
    } else {
      valid(Object.hasOwn(decisions,kind))
      state=decisions[kind]
    }
  }
  return {review:state,reviewer,votes:[...votes],required:gate.count,role:gate.role}
}

export function verifyKnowledge(db,head,policy) {
  const origins = journal(db,head,policy)
  const rows = db.prepare('SELECT * FROM claims ORDER BY id').all()
  valid(rows.length===origins.size)
  if (!rows.length) return
  const active = new Map(accepted(db).map(f=>[f.id,f]))
  const keys = db.prepare('SELECT key FROM dependencies WHERE id=? ORDER BY key')
  const source = rows.some(r=>r.applicability==='current' && r.task.startsWith('t_')) ? tasks : questions
  let current
  for (const row of rows) {
    const origin = origins.get(row.id)
    valid(origin && origin.stale===(row.applicability==='stale'))
    if (origin.stale) continue
    const {signed,index,decisions} = origin
    valid(signed.actor===row.author && signed.action.kind==='submit')
    verifyAttestation(policy,signed,'analyst')
    const item = signed.action.batch[index]
    current ??= Map.groupBy(source(db,policy),r=>r.task.id)
    const hits = current.get(row.task)
    valid(item.task===row.task && hits?.length===1)
    const [task] = hits
    const data = describeFact(task,item)
    valid(isDeepStrictEqual(data,JSON.parse(row.submission)) &&
      row.id===claimId(row.author,signed.action.view,data,item.evidence))
    valid(isDeepStrictEqual(JSON.parse(row.proof),task.proof(item.site)))
    valid(isDeepStrictEqual(keys.all(row.id).map(k=>k.key).sort(),dependencyKeys(task,item)))
    const fact = decodeClaim(row)
    const review = reviewState(policy,fact,decisions)
    valid(row.review===review.review && row.reviewer===review.reviewer)
    if (task.q) {
      validateExtent(task,item,active)
      validateNotes(task,item,active)
    }
  }
}
