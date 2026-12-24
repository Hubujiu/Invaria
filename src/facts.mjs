import { isDeepStrictEqual } from 'node:util'
import { ensure, hash } from './util.mjs'
import { verifyAttestation } from './policy.mjs'
import { tasks } from './tasks.mjs'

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

export function refreshClaims(db,head,staged,policy) {
  const affected = db.prepare(`SELECT d.id,d.key FROM dependencies d JOIN changes x ON x.key=d.key
    JOIN claims c ON c.id=d.id WHERE x.g=? AND c.applicability='current' ORDER BY d.id,d.key`).all(head.g)
  const groups = Map.groupBy(affected,row=>row.id)
  const expire = db.prepare("UPDATE claims SET applicability='stale',reasons=? WHERE id=?")
  const relocate = db.prepare('UPDATE claims SET proof=? WHERE id=?')
  let n = 0, current
  for (const row of db.prepare("SELECT id,task,proof FROM claims WHERE applicability='current' ORDER BY id").all()) {
    const reasons = (groups.get(row.id) ?? []).map(r=>r.key)
    // Only syntax-identical and uniquely relocatable witnesses can carry their
    // prior review. Preserve the original signed submission and log the move.
    if (!reasons.length && JSON.parse(row.proof).some(e=>staged.has(e.file))) {
      current ??= Map.groupBy(tasks(db,policy),r=>r.task.id)
      const hits = current.get(row.task)
      if (hits?.length === 1) {
        const proof = hits[0].proof()
        if (!isDeepStrictEqual(JSON.parse(row.proof),proof)) {
          relocate.run(JSON.stringify(proof),row.id)
          append(db,head,'relocated',row.id,{proof})
        }
      } else reasons.push('ambiguous-or-missing')
    }
    if (reasons.length) {
      expire.run(JSON.stringify(reasons),row.id)
      append(db,head,'stale',row.id,{reasons})
      n++
    }
  }
  return n
}

export function decodeClaim(row) {
  const submission = JSON.parse(row.submission)
  const current = row.applicability === 'current'
  return {id:row.id,task:row.task,author:row.author,reviewer:row.reviewer,review:row.review,
    applicability:row.applicability,evidenceStatus:current ? 'valid':'stale',coverage:'witness',
    active:current && row.review === 'confirmed',reasons:JSON.parse(row.reasons),
    ...submission,evidence:JSON.parse(row.proof)}
}

export function accepted(db) {
  return db.prepare("SELECT * FROM claims WHERE review='confirmed' AND applicability='current' ORDER BY id").all().map(decodeClaim)
}


// The state directory is an operator trust boundary. Check the journal on
// reopen and re-verify both signatures before using any current protected fact.
export function verifyKnowledge(db,head,policy) {
  let chain = null, count=0
  const origins = new Map(), reviews = new Map()
  const valid = ok=>ensure(ok,'INVALID_HISTORY','Inconsistent knowledge journal. No verdict was issued.')
  for (const r of db.prepare('SELECT * FROM events ORDER BY k').iterate()) {
    chain = hash(JSON.stringify([chain,r.k,r.g,r.kind,r.id,r.payload,r.request]))
    valid(r.k === ++count && r.chain === chain)
    if (r.kind === 'submit') {
      const receipt = JSON.parse(r.payload)
      receipt.ids.forEach((id,index)=>origins.set(id,{signed:receipt.signed,index}))
    } else if (['approve','revoke','reject','stale'].includes(r.kind)) {
      reviews.set(r.id,{kind:r.kind,signed:JSON.parse(r.payload).signed})
    }
  }
  valid(chain === head.chain && count === head.k)
  const rows = db.prepare('SELECT * FROM claims ORDER BY id').all()
  valid(rows.length === origins.size)
  let current
  for (const row of rows) {
    const decision = reviews.get(row.id)
    const origin = origins.get(row.id)
    valid(origin && (decision?.kind === 'stale') === (row.applicability === 'stale'))
    if (row.applicability === 'stale') continue
    valid(row.review === ({approve:'confirmed',reject:'rejected',revoke:'revoked'}[decision?.kind] ?? 'proposed'))
    const {signed,index} = origin
    valid(signed.actor === row.author && signed.action.kind === 'submit')
    verifyAttestation(policy,signed,'analyst')
    if (decision) {
      valid(decision.signed.actor === row.reviewer && row.reviewer !== row.author &&
        decision.signed.action.id === row.id && decision.signed.action.kind === decision.kind)
      verifyAttestation(policy,decision.signed,'reviewer')
    }
    const data = JSON.parse(row.submission), {evidence,...initial} = signed.action.batch[index]
    const {rule,entity,module,owner,...submitted} = data
    valid(isDeepStrictEqual(submitted,initial) && row.task === initial.task)
    valid(row.id === claimId(row.author,signed.action.view,data,evidence))
    if (row.review !== 'confirmed') continue
    current ??= Map.groupBy(tasks(db,policy),r=>r.task.id)
    const hits = current.get(row.task)
    valid(hits?.length === 1 && isDeepStrictEqual(JSON.parse(row.proof),hits[0].proof()))
    const task = hits[0].task
    valid(rule===task.rule && entity===task.entity && module===task.module && owner===task.owner)
  }
}
