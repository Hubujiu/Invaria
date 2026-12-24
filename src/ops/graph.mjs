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

export function project(db,args) {
  const {depth=8,limit=250,offset=0} = args
  let {from,to} = args
  ensure((!from && !to) || (from && to && from !== to),'INVALID_INPUT','Provide distinct --from and --to together')
  const edges = [], labels = new Map()
  let unresolved = 0
  for (const row of db.prepare('SELECT file,data FROM links ORDER BY file,pos').iterate()) {
    const {kind,file,target,span,digest,gap} = JSON.parse(row.data)
    if (gap) { unresolved++; continue }
    edges.push({kind,from:file,to:target,file,span,digest})
  }
  for (const fact of accepted(db)) {
    const {file,span,digest} = fact.evidence[0]
    for (const id of [fact.subject,fact.target]) {
      const s = symbol(db,id)
      labels.set('symbol:'+id,s.file+'#'+[...s.owner,s.name].join('.'))
    }
    edges.push({kind:'write',from:'symbol:'+fact.subject,to:'symbol:'+fact.target,
      file,span,digest,claim:fact.id,condition:fact.condition})
  }
  for (const e of edges) e.id = relationId(e)
  if (from) {
    const hasFile = db.prepare('SELECT 1 FROM files WHERE file=?')
    const endpoint = id=>labels.has('symbol:'+id) && !hasFile.get(id) ? 'symbol:'+id : id
    from=endpoint(from)
    to=endpoint(to)
  }
  const pathResult = from ? {from,to,...path(edges,from,to,depth)} : {}
  const shown = from ? edges.filter(e=>pathResult.path.includes(e.id)) : edges
  const page = shown.slice(offset,offset+limit)
  const nodes = [...new Set(page.flatMap(e=>[e.from,e.to]))].sort().map(id=>({id,label:labels.get(id) ?? id}))
  return {nodes,edges:page,...pathResult,unresolved,total:shown.length,offset,
    truncated:offset>0 || shown.length>page.length,...(offset+limit<shown.length && {nextOffset:offset+limit}),
    coverage:'open',meaning:'Static module requests and reviewed conditional writes. No runtime call chain is inferred.'}
}

const escape = text => String(text).replace(/[^\p{L}\p{N} ./_:-]/gu,c=>'&#'+c.codePointAt(0)+';')

export function markdown(head,check,graph) {
  const out = ['# Invaria 架构检查','','已保存的只读视图。请用 `check` 校验当前输入。','',`视图 \`${head.view}\` · 代码代 ${head.g} · 知识修订 ${head.k}`,
    '',`**${check.truth}** · ${check.verdict}`,'',
    '| 规则 | 判定 | 见证 | 缺口 |','|---|---|---|---|']
  for (const r of check.rules) {
    const evidence = r.witnesses.map(w=>escape(w.file)+':'+w.span[0]+(w.claim ? ' · '+w.claim : ''))
    const gaps = r.gaps.map(g=>escape(g.reason)+(g.file ? ' '+escape(g.file):''))
    out.push(`| \`${r.ruleId}\` | ${r.truth} | ${evidence.join('<br>') || '—'} | ${gaps.join('<br>') || '—'} |`)
  }
  for (const gap of check.gaps) out.push('',escape(gap.reason))
  out.push('','## 模块依赖与已确认的写入','',
    `静态依赖与有条件写入共 ${graph.total} 条。未解析请求 ${graph.unresolved} 个。语义覆盖仍开放，未画出的关系待分析。`)
  if (graph.from) out.push('',escape(graph.from)+' → '+escape(graph.to)+' · 路径存在性 '+graph.pathTruth+
    '。上表为完整规则结果，下图仅示查询路径。')
  if (graph.truncated) out.push('','**分页结果**，当前偏移 '+graph.offset+'，已显示 '+graph.edges.length+' 条。')
  const names = new Map(graph.nodes.map(({id},i)=>[id,'n'+i]))
  if (graph.edges.length) {
    out.push('','```mermaid','flowchart LR')
    for (const n of graph.nodes) out.push('  '+names.get(n.id)+'["'+escape(n.label)+'"]')
    for (const e of graph.edges) out.push('  '+names.get(e.from)+' -->|'+e.kind+'| '+names.get(e.to))
    out.push('```')
  }
  out.push('','| 边 ID | 类型 | 源位置 | 条件及审核记录 |','|---|---|---|---|')
  for (const e of graph.edges) out.push(`| \`${e.id}\` | ${e.kind} | ${escape(e.file)}:${e.span[0]} | ${e.claim ? escape(e.condition)+' · '+e.claim : '静态'} |`)
  return out.join('\n')+'\n'
}
