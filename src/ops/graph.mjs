import { endpoints, structure } from '../architecture.mjs'
import { witnessPath } from '../obligations.mjs'
import { accepted } from '../facts.mjs'
import { relationId } from '../index/resolve.mjs'
import { symbol } from '../index/query.mjs'
import { ensure } from '../util.mjs'

function path(edges,from,to,depth) {
  const outgoing = Map.groupBy(edges,e=>e.from), previous = new Map(), seen = new Set([from])
  let next = [from]
  for (let i=0; i<depth && next.length; i++) {
    const level = next
    next=[]
    for (const n of level) for (const e of outgoing.get(n) ?? []) {
      if (seen.has(e.to)) continue
      seen.add(e.to)
      previous.set(e.to,e)
      next.push(e.to)
      if (e.to === to) {
        const links = []
        for (let here=to; here !== from; here=previous.get(here).from) links.unshift(previous.get(here).id)
        return {path:links,pathTruth:'TRUE',frontier:[]}
      }
    }
  }
  return {path:[],pathTruth:'UNKNOWN',frontier:next}
}

// Only an explicitly reviewed composition can connect conditional facts.
// No traversal from a registration into an execution, or between contexts.
function chain(facts,claim) {
  return witnessPath(facts,claim).map(f=>f.id)
}

export function assumptions(facts,claim) {
  const seen = new Set([claim.id])
  for (const id of seen) for (const dep of facts.get(id).requires ?? []) seen.add(dep)
  return [...seen].map(id=>{
    const {condition,unknowns=[],context,reviewer,gaps=[]} = facts.get(id)
    return {id,context,condition,unknowns,reviewer,gaps}
  })
}

export function effects(db,{id,target,context,effect,offset=0,limit=10}) {
  symbol(db,id)
  if (target) symbol(db,target)
  const facts = new Map(accepted(db).map(f=>[f.id,f]))
  const matches = [...facts.values()].filter(f=>{
    const direction = f.effect ?? f.predicate
    return f.subject===id && ['read','write'].includes(direction) && (!effect || effect===direction) &&
      (!target || f.target===target) && (!context || f.context===context)
  })
  const items = matches.slice(offset,offset+limit).map(f=>{
    const excluded = f.coverage==='closed'
    return {...f,meaning:excluded ? 'excluded-in-selected-body':'conditional-request',
      assumptions:assumptions(facts,f),path:excluded ? []:chain(facts,f)}
  })
  return {items,total:matches.length,coverage:'open',contextBound:!!context,
    ...(offset+limit<matches.length && {nextOffset:offset+limit}),
    scope:'Match variant, context and every stated condition before reuse. No match means unknown.'}
}

function lookupPath(edges,facts,from,to,depth) {
  if (!from.startsWith('symbol:')) return path(edges.filter(e=>!e.claim),from,to,depth)
  const direct = edges.find(e=>e.claim && e.from===from && e.to===to)
  if (direct) return {path:[direct.id],pathTruth:'TRUE',frontier:[],assumptions:assumptions(facts,facts.get(direct.claim))}
  const ids = new Map(edges.filter(e=>e.claim).map(e=>[e.claim,e.id]))
  for (const f of facts.values()) {
    if (f.predicate!=='summary' || f.coverage!=='witness' || 'symbol:'+f.subject!==from || 'symbol:'+f.target!==to) continue
    const steps = chain(facts,f)
    if (steps.length<=depth && steps.every(id=>ids.has(id))) {
      return {path:steps.map(id=>ids.get(id)),pathTruth:'TRUE',frontier:[],summary:f.id,assumptions:assumptions(facts,f)}
    }
  }
  return {path:[],pathTruth:'UNKNOWN',frontier:[from]}
}

export function project({db,policy},args) {
  const {variant='default'} = args
  const {depth=8,limit=250,offset=0,kind:filter,context} = args
  let {from,to} = args
  ensure((!from && !to) || (from && to && from !== to),'INVALID_INPUT','Provide distinct --from and --to together')
  const edges = [], labels = new Map()
  let unresolved = 0
  for (const link of structure(db,policy,variant).links) {
    const {kind,file,span,digest,gap,basis}=link
    if (context || filter && kind!==filter) continue
    if (gap) { unresolved++; continue }
    edges.push({kind,...endpoints(link),file,span,digest,...(basis && {basis})})
  }
  const facts = new Map(accepted(db).map(f=>[f.id,f]))
  if (variant!=='default') facts.clear()
  for (const fact of facts.values()) {
    if (context && context!==fact.context) continue
    if (fact.coverage!=='witness' || fact.predicate==='summary' || filter && filter!==fact.predicate) continue
    const {file,span,digest} = fact.evidence[0]
    for (const id of [fact.subject,fact.target]) {
      const s = symbol(db,id)
      labels.set('symbol:'+id,s.file+'#'+[...s.owner,s.name].join('.'))
    }
    edges.push({kind:fact.predicate,from:'symbol:'+fact.subject,to:'symbol:'+fact.target,
      file,span,digest,claim:fact.id,condition:fact.condition,
      reviewer:fact.reviewer,...(fact.schema===2 && {context:fact.context,phase:fact.phase,unknowns:fact.unknowns,gaps:fact.gaps})})
  }
  for (const e of edges) e.id = relationId(e)
  if (from) {
    const hasFile = db.prepare('SELECT 1 FROM files WHERE file=?')
    const endpoint = id=>labels.has('symbol:'+id) && !hasFile.get(id) ? 'symbol:'+id : id
    from=endpoint(from)
    to=endpoint(to)
  }
  const pathResult = from ? {from,to,...lookupPath(edges,facts,from,to,depth)} : {}
  const shown = from ? pathResult.path.map(id=>edges.find(e=>e.id===id)) : edges
  const page = shown.slice(offset,offset+limit)
  const nodes = [...new Set(page.flatMap(e=>[e.from,e.to]))].sort().map(id=>({id,label:labels.get(id) ?? id}))
  return {variant,nodes,edges:page,...pathResult,...(context && {context}),unresolved,total:shown.length,offset,
    truncated:offset>0 || shown.length>page.length,...(offset+limit<shown.length && {nextOffset:offset+limit}),
    coverage:'open',meaning:'Static dependencies and reviewed conditional relations. See phase and assumptions. No runtime outcome is asserted.'}
}

export const escape = text => String(text).replace(/[^\p{L}\p{N} ./_:-]/gu,c=>'&#'+c.codePointAt(0)+';')

export function markdown(head,check,graph) {
  const out = ['# Invaria 架构检查','','已保存的只读视图。请用 `check` 校验当前输入。','',`视图 \`${head.view}\` · 代码代 ${head.g} · 知识修订 ${head.k}`,
    '',`**${check.truth}** · ${check.verdict}`,'',
    '| 规则 | 变体 | 判定 | 见证 | 缺口 |','|---|---|---|---|---|']
  for (const r of check.rules) {
    const evidence = r.witnesses.map(w=>escape(w.file)+':'+w.span[0]+(w.claim ? ' · '+w.claim : ''))
    const gaps = r.gaps.map(g=>escape(g.reason)+(g.file ? ' '+escape(g.file):''))
    out.push(`| \`${r.ruleId}\` | ${r.variant} | ${r.truth} | ${evidence.join('<br>') || '—'} | ${gaps.join('<br>') || '—'} |`)
  }
  for (const gap of check.gaps) out.push('',escape(gap.reason))
  out.push('','## 模块依赖与已确认的语义关系','',
    `静态依赖与有条件关系共 ${graph.total} 条。未解析请求 ${graph.unresolved} 个。语义覆盖仍开放，未画出的关系待分析。`)
  if (graph.variant!=='default') out.push('', '仅展示结构变体 '+escape(graph.variant)+'。语义尚未分析。')
  if (graph.context) out.push('', '关系图限于场景 '+escape(graph.context)+'。规则仍检查完整范围。')
  if (graph.from) out.push('',escape(graph.from)+' → '+escape(graph.to)+' · 路径存在性 '+graph.pathTruth+
    '。上表为完整规则结果，下图仅示查询路径。')
  if (graph.summary) out.push('', '路径摘要 '+escape(graph.summary)+'。成立需同时满足以下条件。')
  if (graph.assumptions) for (const a of graph.assumptions) {
    out.push('', '- '+escape(a.id)+'　'+escape(a.condition)+(a.unknowns.length ? '。未确认 '+escape(a.unknowns.join('、')):''))
  }
  if (graph.truncated) out.push('','**分页结果**，当前偏移 '+graph.offset+'，已显示 '+graph.edges.length+' 条。')
  const names = new Map(graph.nodes.map(({id},i)=>[id,'n'+i]))
  if (graph.edges.length) {
    out.push('','```mermaid','flowchart LR')
    for (const n of graph.nodes) out.push('  '+names.get(n.id)+'["'+escape(n.label)+'"]')
    for (const e of graph.edges) out.push('  '+names.get(e.from)+' -->|'+e.kind+'| '+names.get(e.to))
    out.push('```')
  }
  out.push('','| 边 ID | 类型 | 源位置 | 条件及审核记录 |','|---|---|---|---|')
  for (const e of graph.edges) out.push(`| \`${e.id}\` | ${e.kind} | ${escape(e.file)}:${e.span[0]} | ${e.claim ? escape(e.condition)+' · '+e.claim+
    (e.context ? ' · '+escape(e.context)+' · '+escape(e.phase):'')+
    (e.unknowns?.length ? ' · 未确认 '+escape(e.unknowns.join('、')):'') : '静态'} |`)
  return out.join('\n')+'\n'
}
