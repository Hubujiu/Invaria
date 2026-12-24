import { isDeepStrictEqual } from 'node:util'
import { ensure } from '../util.mjs'
import { attest, schema } from '../policy.mjs'
import { selectTask } from '../tasks.mjs'
import { append, decodeClaim, claimId } from '../facts.mjs'
import { publish } from '../index/store.mjs'

const explanation = text => typeof text === 'string' && text.trim().length && text.length<=4096 && !text.includes('\0')

function validate(db,policy,item) {
  schema(item,['schema','task','variant','subject','target','predicate','condition','reason','evidence'])
  ensure(item.schema === 1 && item.predicate === 'write' && item.variant === 'default' &&
    explanation(item.condition) && explanation(item.reason),'INVALID_CLAIM','Expected a conditional write witness')
  const {task,proof,dependencies} = selectTask(db,policy,item.task)
  const evidenceChain = proof()
  ensure(item.subject === task.subject && item.target === task.target &&
    isDeepStrictEqual(item.evidence,evidenceChain),'INVALID_EVIDENCE','Use the exact task, subject, target and complete evidence chain')
  const {evidence,...fact} = item
  return {fact:{...fact,rule:task.rule,entity:task.entity,module:task.module,owner:task.owner},
    proof:evidenceChain,keys:dependencies()}
}

function submit(db,policy,actor,action) {
  const claims = action.batch
  ensure(claims.length > 0 && claims.length <= 16 && new Set(claims.map(r=>r?.task)).size===claims.length,
    'INVALID_BATCH','Expected 1..16 distinct task submissions')
  const validated = claims.map(c=>validate(db,policy,c))
  const insert = db.prepare("INSERT INTO claims VALUES(?,?,?,?,'proposed',NULL,'current',?,'[]')")
  const dep = db.prepare('INSERT INTO dependencies VALUES(?,?)')
  return validated.map(({fact,proof,keys})=>{
    ensure(!db.prepare(`SELECT 1 FROM claims WHERE task=? AND applicability='current'
      AND review IN ('proposed','confirmed')`).get(fact.task),'DUPLICATE_CLAIM','Task already has a current claim')
    const id = claimId(actor,action.view,fact,proof)
    insert.run(id,fact.task,actor,JSON.stringify(fact),JSON.stringify(proof))
    for (const key of keys) dep.run(key,id)
    return id
  })
}

function review(db,policy,actor,action) {
  const {id,kind,reason} = action
  const row = db.prepare('SELECT * FROM claims WHERE id=?').get(id)
  ensure(row && row.applicability === 'current','STALE_CLAIM','Unknown or stale claim')
  ensure(row.author !== actor,'SELF_REVIEW','The author cannot review this claim')
  ensure(explanation(reason),'INVALID_INPUT','Provide the review rationale')
  const state = {approve:'confirmed',reject:'rejected',revoke:'revoked'}[kind]
  ensure(state && row.review === (kind === 'revoke' ? 'confirmed':'proposed'),'INVALID_REVIEW','Unexpected review state')
  const current = selectTask(db,policy,row.task)
  ensure(isDeepStrictEqual(current.proof(),JSON.parse(row.proof)),'INVALID_EVIDENCE','Proof changed')
  db.prepare('UPDATE claims SET review=?,reviewer=? WHERE id=?').run(state,actor,id)
  return [id]
}

export function decide({db,head,root,policy},kind,args) {
  const view = args['expect-view'], {request}=args
  ensure(typeof request === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(request),'INVALID_INPUT','Expected idempotency key --request')
  const action = {kind,view,request,...(kind === 'submit' ? {batch:args.batch} : {id:args.id,reason:args.reason})}
  const signed = attest(root,policy,args.key,kind === 'submit' ? 'analyst':'reviewer',action)
  const prior = db.prepare('SELECT payload FROM events WHERE request=?').get(request)
  if (prior) {
    const receipt = JSON.parse(prior.payload)
    ensure(isDeepStrictEqual(receipt.signed,signed),'REQUEST_REUSED','A different request used this key')
    return {receipt,replayed:true}
  }
  ensure(view === head.view,'VIEW_CHANGED','Inspect the current view before submitting or reviewing')
  const ids = (kind === 'submit' ? submit : review)(db,policy,signed.actor,action)
  const receipt = {ids,signed}
  append(db,head,kind,ids.length===1 ? ids[0] : null,receipt,request)
  publish(db,head)
  return {receipt,replayed:false}
}

export function listClaims(db,args) {
  const {limit=10,offset=0,id} = args
  const items = db.prepare(`SELECT * FROM claims WHERE (? IS NULL OR id=?) ORDER BY id LIMIT ? OFFSET ?`)
    .all(id ?? null,id ?? null,limit+1,offset).map(decodeClaim)
  ensure(!id || items.length === 1,'INVALID_CLAIM','No such claim')
  if (id) {
    items[0].dependencies = db.prepare('SELECT key FROM dependencies WHERE id=? ORDER BY key').all(id).map(x=>x.key)
    items[0].history = db.prepare('SELECT k,g,kind,id,request,payload,chain FROM events ORDER BY k').all()
      .map(x=>({...x,payload:JSON.parse(x.payload)})).filter(e=>e.id===id || e.payload.ids?.includes(id))
  }
  return {items:items.slice(0,limit),...(items.length>limit && {nextOffset:offset+limit})}
}
