import { ensure, hash } from './util.mjs'
import { matches, moduleFor, validateQuestion, reviewFor, questionKey } from './policy.mjs'
import { keysFor, locate, obligation, semanticDetail, evidenceReader } from './obligations.mjs'
import { symbolsFor, sourceFor, within } from './index/query.mjs'
import { parts } from './knowledge.mjs'

export function binding(db, policy, rule, read) {
  const entity = Object.hasOwn(policy.entities,rule.entity) && policy.entities[rule.entity]
  if (!entity || !Object.hasOwn(policy.modules,entity.owner)) return null
  const target = locate(db,entity.binding,read)
  return target ? {entity,target} : null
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
function *writes(db,policy) {
  for (const rule of policy.rules.filter(r=>r.kind==='ownerWrite').toSorted((a,b)=>a.id<b.id?-1:1)) {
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
        const dependencies = ()=>[...new Set(keysFor([subject,target,...parents]))].sort()
        yield {task:{...task,risk:'protected',predicate:'write',review:reviewFor(policy,{predicate:'write'})},
          proof,dependencies}
      }
    }
  }
}

// Leases are scheduling hints, never evidence. Keep their expiration in the
// event and consult the clock only when trying to acquire or mutate work.
export function activity(db) {
  const states = new Map(), questions = []
  for (const {kind,payload} of db.prepare(`SELECT kind,payload FROM events
      WHERE k>coalesce((SELECT max(k) FROM events WHERE kind='task-reset'),0)
        AND (kind GLOB 'task-*' OR kind='submit') ORDER BY k`).iterate()) {
    const item = JSON.parse(payload)
    if (kind==='task-retired') {
      states.delete(item.task)
      continue
    }
    const {signed:{actor,action},until,task} = item
    if (kind==='task-open') questions.push(action.question)
    if (kind==='task-take') states.set(task,{status:'leased',actor,until})
    if (kind==='task-release') states.delete(task)
    if (kind==='task-abstain') states.set(task,{status:'abstained',actor,reason:action.reason})
    if (kind==='submit') for (const item of action.batch) states.delete(item.task)
  }
  return {states,questions}
}

export function *questions(db,policy,work=activity(db)) {
  const read = evidenceReader(db)
  for (const q of policy.questions) yield obligation(db,policy,q,'policy',read)
  for (const q of work.questions) yield obligation(db,policy,q,'agent',read)
}

export function *tasks(db,policy,work=activity(db)) {
  yield* questions(db,policy,work)
  yield* writes(db,policy)
}

export function selectTask(db,policy,id) {
  // The policy reserves t_ for syntax tasks. A named lookup never needs to
  // enumerate every possible write in the architecture domain.
  const source = id.startsWith('t_') ? writes : questions
  const matches = [...source(db,policy)].filter(r=>r.task.id===id || r.task.key===id)
  ensure(matches.length === 1,'INVALID_TASK','Unknown or ambiguous task. Use queue.')
  return matches[0]
}

export function requireLease(work,id,actor) {
  const lease = work.states.get(id)
  ensure(lease?.status!=='leased' || lease.actor===actor || lease.until<=Date.now(),
    'TASK_LEASED','Another analyst holds the current lease')
}

const relevant = `applicability='current' AND review IN ('proposed','confirmed','disputed')
  AND NOT (review='confirmed' AND coalesce(json_extract(submission,'$.extent'),'witness')='partial')`

export function pending(db,id) {
  return db.prepare('SELECT id,review FROM claims WHERE task=? AND '+relevant).get(id)
}

export function taskEvent(db,policy,actor,action) {
  const work = activity(db)
  if (action.kind==='task-open') {
    const q = action.question
    validateQuestion(q)
    ensure(![...policy.questions,...work.questions].some(r=>questionKey(r)===questionKey(q)),'DUPLICATE_TASK','Question already registered')
    const {task} = obligation(db,policy,q,'agent')
    ensure(!task.missing.length,'UNRESOLVED_BINDING','Choose unique declarations for an ad hoc question')
    return {task:task.id,key:q.id}
  }
  const {task} = selectTask(db,policy,action.id)
  const existing = work.states.get(task.id)
  ensure(!pending(db,task.id),'TASK_BUSY','Await review or resolve the dispute first')
  requireLease(work,task.id,actor)
  if (action.kind==='task-release') ensure(existing?.status==='leased' && existing.actor===actor,
    'LEASE_REQUIRED','Release only your own lease')
  return {task:task.id,...(task.key && {key:task.key}),...(action.kind==='task-take' && {until:Date.now()+action.seconds*1000})}
}

function stateByTask(db,work) {
  const status = new Map()
  // Approval history can be restored into a different physical row order.
  // Submission sequence is part of the verified journal.
  for (const row of db.prepare(`SELECT c.task,c.id,c.review,json_extract(c.submission,'$.extent') AS extent,c.applicability,
      json_extract(c.submission,'$.question') AS name FROM events e JOIN json_each(e.payload,'$.ids') j
      JOIN claims c ON c.id=j.value WHERE e.kind='submit' ORDER BY e.k,j.key`).iterate()) {
    if (row.applicability==='stale') {
      if (row.name) status.set(row.name,{status:'stale',previous:row.id})
    } else if (row.review==='returned' || row.extent==='partial' && row.review==='confirmed') {
      status.set(row.task,{status:'needs-evidence',previous:row.id})
    } else if (row.review==='revoked' || row.review==='rejected') status.delete(row.task)
    else status.set(row.task,{status:row.review,claim:row.id})
  }
  for (const [task,meta] of work.states) status.set(task,meta)
  return status
}

function statusFor(state,task) {
  return state.get(task.id) ?? (task.missing?.length ? {status:'blocked'} : state.get(task.key)) ?? {status:'open'}
}

export function queue(db,policy,{limit=10,offset=0,path,predicate,risk,status}) {
  const work = activity(db)
  const state = stateByTask(db,work)
  const rows = []
  for (const {task} of tasks(db,policy,work)) {
    if (path && path !== task.file && !task.file.startsWith(path+'/')) continue
    if (predicate && predicate!==task.predicate || risk && task.risk!==risk) continue
    const meta = statusFor(state,task)
    if (!status || status===meta.status) rows.push({...task,...meta})
  }
  const priority = r=>Number(r.status!=='stale')*8+Number(r.risk!=='protected')*4+
    Number(['confirmed','proposed','leased','abstained'].includes(r.status))*2+Number(!r.key)
  rows.sort((a,b)=>priority(a)-priority(b))
  const next = offset+limit
  return {items:rows.slice(offset,next),total:rows.length,...(next<rows.length && {nextOffset:next}),
    coverage:'open',scope:'Assigned questions and named direct write candidates. Empty queue cannot prove absence.'}
}

// Explain the policy at the selected declaration. A lexical parent can
// suggest a narrower question, never satisfy its child's write obligation.
function guidance(db,policy,{q,task}) {
  if (task.origin!=='agent' || task.missing.length || !task.module || !matches(task.file,policy.domain)) return
  const indirect = ['call','flow'].includes(q.predicate)
  if (!indirect && q.predicate!=='write' && !(q.predicate==='summary' && q.effect==='write')) return
  const read = evidenceReader(db)
  const resources = []
  let total = 0, parent
  for (const rule of policy.rules.filter(r=>r.kind==='ownerWrite').toSorted((a,b)=>a.id<b.id?-1:1)) {
    const ref = policy.entities[rule.entity]?.binding
    const exact = ref===q.to
    if (exact ? !indirect : !ref?.startsWith(q.to+'.')) continue
    const b = binding(db,policy,rule,read)
    if (!b || b.entity.owner===task.module) continue
    if (!exact) {
      parent ??= locate(db,q.to,read)
      const path = [...parent.owner,parent.name]
      if (!path.every((name,i)=>b.target.owner[i]===name) || !within(b.target.span,parent.span)) continue
    }
    total++
    if (resources.length<10) resources.push({rule:rule.id,owner:b.entity.owner,binding:ref,
      relation:exact?'exact':'member'})
  }
  if (total) return {predicate:'write',rules:resources.map(r=>r.rule),resources,total,
    note:'所有者规则只核对直接请求。call、flow、摘要及上层声明都不能证明成员写入。核实操作与精确目标后，可另开 write 并独立审核。证据不足保留未知。'}
}

export function detail(db,policy,args) {
  const row = selectTask(db,policy,args.id)
  if (row.q) {
    const meta = statusFor(stateByTask(db,activity(db)),row.task)
    const governance = guidance(db,policy,row)
    const record = row.task.predicate==='summary' && row.task.origin==='agent' ?
      {notes:'正向摘要须用 --notes。见 guide SUMMARY。用 --requires 按顺序连接已审事实。',parts} : null
    return {...semanticDetail(row,args),...meta,...(governance && {governance}),...(record && {record})}
  }
  const {task,proof,dependencies} = row
  ensure(args.site===undefined && !args.extent && !args.requires,'INVALID_TASK','Use the direct witness template')
  return {task,question:'Does this operation directly request a write to this resource? State when, why and what remains unknown.',
    coverage:'witness',dependencies:dependencies(),template:{schema:1,task:task.id,predicate:'write',variant:'default',
      subject:task.subject,target:task.target,condition:'',reason:'',evidence:proof()}}
}

export function workload(db,policy) {
  const {items} = queue(db,policy,{limit:Infinity})
  const direct = {known:0,confirmed:0,proposed:0,open:0}
  const groups = {status:{},predicate:{},risk:{},module:Object.create(null)}
  const assigned = {policy:{known:0,decided:0},agent:{known:0,decided:0},syntax:{known:0,decided:0}}
  let decided = 0
  for (const r of items) {
    if (!r.key) {
      direct.known++
      direct[['confirmed','proposed'].includes(r.status) ? r.status:'open']++
    }
    const source = assigned[r.origin ?? 'syntax']
    source.known++
    if (r.status==='confirmed') { decided++; source.decided++ }
    for (const [field,counters] of Object.entries(groups)) {
      const key = r[field] ?? '(unassigned)'
      const group = counters[key] ??= {known:0,decided:0}
      group.known++
      if (r.status==='confirmed') group.decided++
    }
  }
  return {directWriteQuestions:direct,obligations:{known:items.length,decided,
    remaining:items.length-decided,assigned,by:groups,discovery:'open'}}
}

// Read current or retired revisions by their opaque ID. Keep actor decisions
// even for abstentions that have no corresponding claim.
export function taskHistory(db,{id,limit=10,offset=0}) {
  const events = []
  const claims = new Set()
  for (const row of db.prepare('SELECT k,g,kind,id,payload FROM events ORDER BY k').iterate()) {
    const {signed,ids,task,key,until} = JSON.parse(row.payload)
    const base={k:row.k,g:row.g,kind:row.kind,actor:signed?.actor,reason:signed?.action.reason}
    if (task===id || key===id) events.push({...base,task,key,until})
    if (row.kind==='submit') {
      for (const [i,item] of signed.action.batch.entries()) {
        const {question} = JSON.parse(db.prepare('SELECT submission FROM claims WHERE id=?').get(ids[i]).submission)
        if (item.task===id || question===id) {
          claims.add(ids[i])
          events.push({...base,claim:ids[i],task:item.task})
        }
      }
    } else if (claims.has(row.id)) events.push({...base,claim:row.id})
  }
  return {items:events.slice(offset,offset+limit),total:events.length,
    ...(offset+limit<events.length && {nextOffset:offset+limit})}
}
