import pkg from '../package.json' with {type:'json'}
// Preserve formulas and punctuation for terminal readers while preventing
// source text from opening a table cell, link, block, or raw HTML tag.
const escape = text=>String(text).replace(/[\p{C}\p{Zl}\p{Zp}<>&`\\[\]*|~!$]/gu,c=>'&#'+c.codePointAt(0)+';')

const titles={architecture:'架构定义与实现映射',modules:'模块依赖',calls:'已审调用',data:'数据请求与流向'}
const captions={
  architecture:'层次、入口、资源归属来自策略。注册、选择和映射来自独立复核的条件事实。',
  modules:'同一方向和类型的静态依赖折叠为一条边。自环可表示模块内部依赖，未归属的文件单独汇总。',
  calls:'仅含已审调用。相邻箭头的场景和前提可能不同，已复核的路径见业务记录。',
  data:'读写箭头从操作指向资源，flow 表示已复核的传递方向。请求发出不保证持久化成功。'
}
const parts={inputs:'输入',branches:'分支',transform:'变换',request:'请求',order:'顺序',failure:'异常',limits:'边界'}
const location = w=>escape(w.file)+(w.span?':'+w.span[0]+':'+w.span[1]:'')
const label = s=>s.replace(/[^\p{L}\p{N} ._/:~-]/gu,c=>'#'+c.codePointAt(0)+';')
const join = xs=>xs.map(escape).join('、') || '—'

export function mermaid(diagrams,meta) {
  const out=['flowchart LR','  %% '+meta.view+' '+meta.variant+' coverage=open']
  for (const [i,d] of diagrams.entries()) {
    const names=new Map(d.nodes.map(({id},j)=>[id,'n'+i+'_'+j]))
    out.push('  subgraph g'+i+'["'+titles[d.kind]+'"]')
    for (const {id,label:text} of d.nodes) out.push('    '+names.get(id)+'["'+label(text)+'"]')
    if (!d.nodes.length) out.push('    unknown'+i+'["待分析"]')
    for (const e of d.edges) {
      const text=[e.kind,e.context,e.status==='unknown'?'未绑定':'',e.proofs.length>1?'×'+e.proofs.length:'']
        .filter(Boolean).join(' ')
      out.push('    %% '+e.id+' count='+e.proofs.length)
      const arrow=e.basis==='policy'?' -.->':' -->'
      out.push('    '+names.get(e.from)+arrow+'|"'+label(text)+'"| '+names.get(e.to))
    }
    out.push('  end')
  }
  return out.join('\n')+'\n'
}

function findings(out,check) {
  out.push('## 治理结论','','| 规则 | 变体 | 判定 | 违规证据 | 缺口 |','|---|---|---|---|---|')
  for (const r of check.rules) {
    const hits=r.witnesses.map(w=>[location(w),w.claim ?? w.id,
      w.target && '→ '+escape(w.target),w.condition && escape(w.condition),
      w.cycleMembers && '环内模块 '+join(w.cycleMembers)].filter(Boolean).join(' '))
    const gaps=r.gaps.map(g=>[escape(g.reason),g.file && location(g),g.module && escape(g.module),
      g.files && g.files+' 个文件'].filter(Boolean).join(' '))
    out.push(`| ${r.ruleId} | ${r.variant} | ${r.truth} | ${hits.join('<br>') || '—'} | ${gaps.join('<br>') || '—'} |`)
  }
  for (const gap of check.gaps) out.push('',escape(gap.reason))
}

function business(out,accounts) {
  if (!accounts.length) return
  out.push('## 可复用的业务知识','')
  for (const a of accounts) {
    out.push('### '+escape(a.question),'','场景 '+escape(a.context)+' · 审核 '+escape(a.reviewer)+' · `'+a.id+'`','',
      '适用条件为 '+escape(a.conclusion.condition)+'。未确认项为 '+join([...a.conclusion.unknowns,...a.conclusion.gaps])+'。','')
    for (const [i,p] of a.path.entries()) {
      out.push(`${i+1}. ${escape(p.from)} → ${escape(p.to)} · ${p.predicate} · ${location(p.citations[0])} · \`${p.id}\``,
        '   - '+escape(p.condition)+'。未确认 '+join([...p.unknowns,...p.gaps]))
    }
    for (const p of a.support) out.push('- 补充依据 '+location(p.citations[0])+' · '+escape(p.condition)+' · `'+p.id+'`')
    out.push('','| 业务判断 | 对应步骤 | 复核结论 | 依据 |','|---|---|---|---|')
    for (const note of a.notes) {
      out.push(`| ${parts[note.part]} | ${note.hop} | ${escape(note.text)} | ${location(note.proof)} |`)
    }
    out.push('')
  }
}

export function document(r) {
  const {scope,check,unknown}=r
  const out=['# Invaria 架构报告','',
    `**${check.truth}** · ${check.verdict} · 必检变体 ${join(check.requiredVariants)}`,'',
    `代码代 ${r.g} · 知识修订 ${r.k} · 图表变体 ${r.variant} · 语法已解析 ${scope.parsedFiles}/${scope.files} 个文件`,
    '', '视图 `'+r.view+'` · 快照 `'+r.snapshot+'`'+(r.revision?' · 提交 `'+r.revision+'`':''),
    '', '本报告反映已保存的视图。只有对当前输入运行 `check` 或 `pr` 才能作门禁。UNKNOWN 需要复核。','']
  findings(out,check)
  out.push('','## 导航与覆盖','', '策略范围 '+escape(r.architecture.domain)+' · 受信修订 '+(r.policyHash ?? '未知'),'',
    '| 模块 | 路径 | 已解析文件 / 文件 | 所有资源 |','|---|---|---|---|')
  for (const m of scope.modules) {
    out.push(`| ${m.name ?? '未归属或重叠'} | ${join(m.paths ?? [])} | ${m.parsedFiles}/${m.files} | ${join(m.entities ?? [])} |`)
  }
  out.push('')
  for (const d of r.architecture.declarations) {
    out.push('- '+(d.type==='entry'?'入口':'资源')+' '+escape(d.name)+' · '+escape(d.module)+' · '+d.status+
      (d.binding?' · '+escape(d.binding):'')+(d.span?' · '+location(d):''))
  }
  out.push('',`语义覆盖仍开放。${r.unresolved} 条静态请求尚未解析，${scope.ignored.length} 个忽略项，${unknown.pending.length} 个已知任务待处理。`,
    '',r.variant==='default'?'从 `queue` 和 `task show ID` 补证。未发现的实现与未画出的路径均保留未知。':'该结构变体尚无适用的语义审批。','')
  if (unknown.pending.length) {
    const groups=Map.groupBy(unknown.pending,p=>p.status)
    out.push('任务状态为 '+[...groups].map(([s,items])=>s+' '+items.length).join('、')+'。详见文末任务清单。','')
  }
  business(out,r.knowledge)
  out.push('## 关系图','','虚线为策略声明，实线为静态引用或已审语义。聚合关系可在同视图 JSON 的 `proofs` 展开。','')
  for (const d of r.diagrams) {
    out.push('### '+titles[d.kind],'',captions[d.kind],'',`${d.nodes.length} 个节点 · ${d.edges.length} 条图边`,'')
    if (!d.edges.length) out.push('待分析。当前视图缺少该类关系的证据。','')
    out.push('```mermaid',mermaid([d],r).trimEnd(),'```','')
  }
  out.push('## 关系证据','','<details>',`<summary>展开 ${r.relations.length} 条底层关系</summary>`,'','| 边 | 类型与场景 | 源位置 | 条件、未知与审批 |','|---|---|---|---|')
  for (const e of r.relations) {
    const proof=e.claim ? [escape(e.condition),'未确认 '+join([...(e.unknowns ?? []),...(e.gaps ?? [])]),
      escape(e.reviewer),'`'+e.claim+'`'].join(' · '):escape(e.to)+' · '+(e.basis ?? '静态')
    out.push(`| \`${e.id}\` | ${join([e.kind,e.context,e.phase].filter(Boolean))} | ${location(e)} | ${proof} |`)
  }
  out.push('','</details>')
  if (unknown.pending.length) {
    out.push('','## 待分析任务','','<details>',`<summary>展开 ${unknown.pending.length} 个问题和候选位置</summary>`,'')
    for (const p of unknown.pending) out.push('- '+p.status+' · '+p.predicate+' · '+escape(p.file)+
      (p.name?'#'+escape(p.name):'')+' · `'+p.id+'`')
    out.push('','</details>')
  }
  return out.join('\n')+'\n'
}

const uri = file=>file.split('/').map(s=>encodeURIComponent(s)).join('/')

export function sarif(meta,check) {
  const rules=new Map(), results=[]
  function record(rule,item,error) {
    const {ruleId,variant,truth}=rule
    const text=error ? ruleId+' violation ('+variant+')' : 'Review required ('+variant+') '+item.reason
    const row={ruleId,level:error?'error':'warning',message:{text},
      properties:{variant,truth,kind:error?'violation':'gap',evidence:item}}
    if (item.file) {
      const physicalLocation={artifactLocation:{uri:uri(item.file)}}
      if (item.span) {
        const [startLine,startColumn,endLine,endColumn]=item.span
        physicalLocation.region={startLine,startColumn,endLine,endColumn}
      }
      row.locations=[{physicalLocation}]
    }
    results.push(row)
  }
  for (const rule of check.rules) {
    rules.set(rule.ruleId,{id:rule.ruleId,shortDescription:{text:rule.kind}})
    for (const hit of rule.witnesses) record(rule,hit,true)
    for (const gap of rule.gaps) record(rule,gap,false)
  }
  for (const gap of check.gaps) {
    const ruleId='invaria/unknown'
    rules.set(ruleId,{id:ruleId,shortDescription:{text:'No executable gate'}})
    record({ruleId,variant:'default',truth:'UNKNOWN'},gap,false)
  }
  const properties={...meta,truth:check.truth,verdict:check.verdict,requiredVariants:check.requiredVariants,
    resultsByRule:check.rules.map(({ruleId,variant,truth})=>({ruleId,variant,truth}))}
  return {version:'2.1.0',$schema:'https://json.schemastore.org/sarif-2.1.0.json',
    runs:[{tool:{driver:{name:'Invaria',version:pkg.version,rules:[...rules.values()]}},
      columnKind:'utf16CodeUnits',properties,results}]}
}
