import { isDeepStrictEqual } from 'node:util'
import { ensure } from '../util.mjs'
import { attest, reviewFor, questionKey } from '../policy.mjs'
import { activity, pending, requireLease, selectTask, taskEvent } from '../tasks.mjs'
import { template, validateExtent } from '../obligations.mjs'
import { accepted, append, claimId, decodeClaim, dependencyKeys, describeFact, invalidate,
  reviewState, verifyKnowledge } from '../facts.mjs'
import { publish } from '../index/store.mjs'
import { validateNotes } from '../knowledge.mjs'

function validate(db,policy,item,current) {
  const row = selectTask(db,policy,item.task)
  const {task} = row
  ensure(item.schema===(row.q ? 2:1) && item.predicate===task.predicate && item.variant==='default' &&
    item.task===task.id && item.context===task.context,'INVALID_CLAIM','Use the current question revision and context')
  const proof = row.proof(item.site)
  ensure(item.subject===task.subject && item.target===task.target &&
    isDeepStrictEqual(item.evidence,proof),'INVALID_EVIDENCE','Use the exact subject, target, site and complete evidence chain')
  if (row.q) {
    validateExtent(row,item,current)
    validateNotes(row,item,current,true)
  }
  return {fact:describeFact(row,item),proof,keys:dependencyKeys(row,item)}
}

function submit(db,policy,actor,action) {
  const claims = action.batch
  ensure(new Set(claims.map(r=>r.task)).size===claims.length,'INVALID_BATCH','Submit distinct tasks')
  const work = activity(db)
  const current = new Map(accepted(db).map(f=>[f.id,f]))
  const validated = claims.map(c=>validate(db,policy,c,current))
  const insert = db.prepare("INSERT INTO claims VALUES(?,?,?,?,'proposed',NULL,'current',?,'[]')")
  const dep = db.prepare('INSERT INTO dependencies VALUES(?,?)')
  return validated.map(({fact,proof,keys})=>{
    requireLease(work,fact.task,actor)
    ensure(!pending(db,fact.task),'DUPLICATE_CLAIM','A pending, contested or active claim already covers this task')
    const id = claimId(actor,action.view,fact,proof)
    insert.run(id,fact.task,actor,JSON.stringify(fact),JSON.stringify(proof))
    for (const key of keys) dep.run(key,id)
    return id
  })
}

function history(db,id) {
  return db.prepare(`SELECT k,g,kind,id,request,payload,chain FROM events
    WHERE id=? OR (kind='submit' AND EXISTS(SELECT 1 FROM json_each(events.payload,'$.ids') WHERE value=?))
    ORDER BY k`).all(id,id).map(x=>({...x,payload:JSON.parse(x.payload)}))
}

function decisions(events) {
  return events.filter(e=>!['submit','stale','relocated'].includes(e.kind))
    .map(e=>({kind:e.kind,signed:e.payload.signed}))
}

const allowed = {approve:['proposed'],reject:['proposed','disputed'],return:['proposed'],
  revoke:['confirmed'],dispute:['confirmed','proposed']}

function decideReview(db,policy,signed,row) {
  const {actor,action:{id,kind}} = signed
  ensure(row?.applicability==='current','STALE_CLAIM','Unknown or stale claim')
  ensure(row.author!==actor,'SELF_REVIEW','The author cannot review this claim')
  ensure(allowed[kind].includes(row.review),'INVALID_REVIEW','Unexpected review state')
  const prior = decisions(history(db,id))
  ensure(!prior.some(r=>r.kind==='approve' && r.signed.actor===actor) || kind!=='approve',
    'DUPLICATE_VOTE','Approval already recorded')
  const state = reviewState(policy,decodeClaim(row),[...prior,{kind,signed}])
  db.prepare('UPDATE claims SET review=?,reviewer=? WHERE id=?').run(state.review,actor,id)
  return {ids:[id],...state}
}

// Only policy-declared alternatives are mutually exclusive. Two different
// nearby call sites, or different conditions, are not evidence of conflict.
function reconcile(db,head,receipt,kind) {
  const [id] = receipt.ids
  if (kind==='revoke' || kind==='dispute') return invalidate(db,head,[[id,[kind]]])
  if (receipt.review!=='confirmed') return 0
  const fact = decodeClaim(db.prepare('SELECT * FROM claims WHERE id=?').get(id))
  if (!fact.active || !fact.exclusive) return 0
  const rivals = db.prepare(`SELECT id,review FROM claims WHERE applicability='current' AND id!=?
    AND review IN ('confirmed','disputed') AND json_extract(submission,'$.exclusive')=?
    AND json_extract(submission,'$.extent')!='partial' ORDER BY id`).all(id,fact.exclusive)
  if (!rivals.length) return 0
  const ids = [id,...rivals.filter(r=>r.review==='confirmed').map(r=>r.id)]
  const group = [id,...rivals.map(r=>r.id)].sort()
  for (const target of ids) {
    db.prepare("UPDATE claims SET review='disputed' WHERE id=?").run(target)
    append(db,head,'conflict',target,{group,exclusive:fact.exclusive})
  }
  return invalidate(db,head,ids.map(i=>[i,['conflict']]))
}

function prepareAction(db,policy,kind,args,prior) {
  const {state,ref,key,impact,'expect-view':view,request,...fields} = args
  const base = {kind,view,request}
  if (kind==='task-open') return {...base,question:{id:'agent_'+questionKey(fields),...fields}}
  if (kind==='task-take') return {...base,seconds:1800,...fields}
  if (kind!=='propose') return {...base,...fields}
  let batch = prior?.signed.action.batch
  if (!batch) {
    const row = selectTask(db,policy,fields.id)
    ensure(row.q,'INVALID_TASK','For a syntax-only candidate, use task and claim submit')
    batch = [template(row,fields)]
  }
  return {...base,kind:'submit',proposal:fields,batch}
}

export function decide({db,head,root,policy},method,args) {
  const {request}=args
  ensure(/^[A-Za-z0-9_.-]{1,100}$/.test(request),'INVALID_INPUT','Expected idempotency key --request')
  const old = db.prepare('SELECT payload FROM events WHERE request=?').get(request)
  const prior = old && JSON.parse(old.payload)
  ensure(prior || args['expect-view']===head.view,'VIEW_CHANGED','Inspect the current view before submitting or reviewing')
  const action = prepareAction(db,policy,method,args,prior)
  const {kind} = action
  const task = kind.startsWith('task-')
  const row = !task && kind!=='submit' && db.prepare('SELECT * FROM claims WHERE id=?').get(action.id)
  const role = task || kind==='submit' ? 'analyst' : row ? reviewFor(policy,decodeClaim(row)).role : 'reviewer'
  const signed = attest(root,policy,args.key,role,action)
  if (prior) {
    ensure(isDeepStrictEqual(prior.signed,signed),'REQUEST_REUSED','A different request used this key')
    return {receipt:prior,replayed:true}
  }
  const result = task ? {ids:[],...taskEvent(db,policy,signed.actor,action)} :
    kind==='submit' ? {ids:submit(db,policy,signed.actor,action)} : decideReview(db,policy,signed,row)
  const receipt = {...result,signed}
  const id = receipt.ids.length===1 ? receipt.ids[0] : null
  append(db,head,kind,id,receipt,request)
  const invalidated = reconcile(db,head,receipt,kind)
  verifyKnowledge(db,head,policy)
  publish(db,head)
  const review = row && db.prepare('SELECT review FROM claims WHERE id=?').get(id).review
  return {receipt,replayed:false,...(review && {review,invalidated})}
}

export function listClaims(db,policy,args) {
  const {limit=10,offset=0,id,context,predicate} = args
  const filter = [], params=[]
  if (id) { filter.push('id=?'); params.push(id) }
  if (predicate) { filter.push("json_extract(submission,'$.predicate')=?"); params.push(predicate) }
  if (context) { filter.push("json_extract(submission,'$.context')=?"); params.push(context) }
  if (args.active) filter.push(`review='confirmed' AND applicability='current'
    AND coalesce(json_extract(submission,'$.extent'),'witness')!='partial'`)
  const where = filter.length ? ' WHERE '+filter.join(' AND ') : ''
  const items = db.prepare('SELECT * FROM claims'+where+' ORDER BY id LIMIT ? OFFSET ?')
    .all(...params,limit+1,offset).map(decodeClaim)
  ensure(!id || items.length===1,'INVALID_CLAIM','No such claim')
  if (id) {
    const [item] = items
    item.dependencies = db.prepare('SELECT key FROM dependencies WHERE id=? ORDER BY key').all(id).map(x=>x.key)
    item.history = history(db,id)
    if (item.applicability==='current') item.authorization=reviewState(policy,item,decisions(item.history))
  }
  const page = items.slice(0,limit)
  return {items:args.brief ? page.map(brief) : page,...(items.length>limit && {nextOffset:offset+limit})}
}

// Knowledge-only readers still need the limitations, provenance, and
// locations of all supporting declarations. Full proofs remain on claim show.
function brief(fact) {
  const {evidence,schema,site,extent,task,module,...body} = fact
  return {...body,citations:evidence.map(({role,file,span})=>[role,file,...span])}
}
