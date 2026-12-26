import { ensure, hash } from './util.mjs'
import { witnessPath } from './obligations.mjs'

// One reviewed account of a concrete path. Notes point into the active
// proofs by hop, so a harmless relocation never leaves an old line number.
export const parts = {
  inputs:'调用者、实际参数与默认值。区分原始输入与筛选结果。',
  branches:'逐项写出进入条件、提前返回和空集合。区分跳过与空批次调用。',
  transform:'给出确切变换、运算次序、单位、边界值或透传。保留关键公式。',
  request:'最终向谁请求什么，精确到资源、参数、值或字段。',
  order:'从发起到等待、返回、提交的先后顺序，哪些操作可跳过。',
  failure:'谁捕获什么，何时重试、传播、补偿或清理，具体作用于哪个对象。',
  limits:'可观察的结果与不能保证的结果。区分请求、内存变化、实际持久化。'
}

export function validateNotes(row,item,current,submitting=false) {
  if (!item.notes) {
    // Old signed summaries remain readable as claims, never as structured knowledge.
    const required = row.task.origin==='agent' && item.predicate==='summary' && item.extent==='witness'
    ensure(!submitting || !required,'KNOWLEDGE_REQUIRED','Use --notes for a new business summary. See guide SUMMARY.')
    return
  }
  ensure(item.extent==='witness' && ['read','write','summary'].includes(item.predicate),
    'INVALID_NOTES','Only a witnessed read, write or conditional summary can carry a business account')
  const path = witnessPath(current,item)
  const missing = new Set(Object.keys(parts)), seen=new Set(), touched=new Set()
  for (const {part,hop,text} of item.notes) {
    ensure(Object.hasOwn(parts,part) && Number.isSafeInteger(hop) && hop>=1 && hop<=path.length,
      'INVALID_NOTES','Use a known part and a 1-based hop of the expanded path')
    const key=JSON.stringify([hop,part,text.trim()])
    ensure(!seen.has(key),'INVALID_NOTES','Duplicate note')
    seen.add(key)
    if (part==='inputs' && hop!==1 || part==='request' && hop!==path.length) continue
    missing.delete(part)
    touched.add(hop)
  }
  ensure(!missing.size && touched.size===path.length,'INCOMPLETE_NOTES',
    'Cover every hop. Place inputs on the first and request on the last. Missing: '+[...missing].join(', '))
}

function cite({role,file,span,digest,sha}) {
  return {role,file,span,digest,sha}
}

function entry(f) {
  const {id,from,to,predicate,condition,reason,unknowns=[],requires=[],author,context,gaps=[]}=f
  return {id,from,to,predicate,context,condition,reason,unknowns,requires,author,gaps,citations:f.evidence.map(cite)}
}

export function account(fact,current) {
  const edges = witnessPath(current,fact)
  const used = new Set([fact.id,...edges.map(e=>e.id)])
  const support = []
  for (const id of used) {
    const source = id===fact.id ? fact : current.get(id)
    for (const parent of source.requires ?? []) if (!used.has(parent)) {
      used.add(parent)
      support.push(entry(current.get(parent)))
    }
  }
  const notes = fact.notes.map(({part,hop,text,basis='subject'})=>{
    const edge=edges[hop-1]
    const proof=basis==='operation' ? edge.evidence[0] : edge.evidence.find(e=>e.role===basis)
    return {part,hop,text,claim:edge.id,proof:cite(proof)}
  })
  return {id:fact.id,question:fact.prompt,context:fact.context,effect:fact.effect ?? fact.predicate,
    conclusion:entry(fact),path:edges.map(entry),support,notes,coverage:'open'}
}

export function knowledge(facts,{id,context,query,offset=0,limit=10}) {
  const current = new Map(facts.map(f=>[f.id,f]))
  const matches = facts.filter(f=>f.notes && (!id || f.id===id) && (!context || f.context===context) &&
    (!query || [f.prompt,f.from,f.to,...f.notes.map(n=>n.text)].some(t=>t.includes(query))))
  const items=matches.slice(offset,offset+limit).map(f=>({...account(f,current),reviewer:f.reviewer}))
  return {items,total:matches.length,...(matches.length>offset+limit && {nextOffset:offset+limit}),
    coverage:'open',meaning:'仅返回当前已审业务记录。空结果保持未知。其他已审关系用 claim list --active 查询。'}
}

// This acknowledgement binds a vote to an exact proposal and knowledge view.
// It cannot attest that the reviewer actually thought through the scenario.
function stamp(view,id) { return hash(JSON.stringify(['review-v1',view,id]),'base64url') }

export function reviewPacket(fact,facts,view) {
  ensure(fact.review==='proposed' && fact.applicability==='current','INVALID_REVIEW','Choose a current proposal')
  const current = new Map(facts.map(f=>[f.id,f]))
  const result = {claim:fact.id,preview:fact.notes ? account(fact,current) : entry(fact),
    status:'pending',check:'先独立回答，再只看预览复述。特别检查分支、变换、异常、精确对象与成功边界。遗漏请退回补证。'}
  if (fact.notes) {
    result.stamp=stamp(view,fact.id)
    result.approve='claim approve ID --seen STAMP --probe 具体反例或边界输入 --answer 仅凭预览可推导的结果 --reason 复核依据'
  }
  return result
}

export function validateVote(fact,action) {
  const {seen,probe,answer} = action
  if (!fact.notes) {
    ensure(!seen && !probe && !answer,'INVALID_REVIEW','No business account to challenge')
    return
  }
  ensure(seen===stamp(action.view,fact.id) && probe?.trim() && answer?.trim() && probe.trim()!==answer.trim(),
    'REVIEW_REQUIRED','Run review ID on the current view. Supply --seen, --probe and --answer or return for evidence.')
}
