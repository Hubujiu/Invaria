// Keep totals and diagnostic indices global. Paginate only what is presented.
const pageSize=20
function contractCard(c) {
  if(!c)return ''
  const v=c.verification
  const label={passed:'验证通过',failed:'验证失败',required:'等待受信验证'}
  const reason={'missing-test':'找不到受保护测试','missing-proof':'当前版本缺少验证记录','invalid-proof':'验证记录无效'}
  const changed=c.expected && c.expected!==c.signature
  return `<div class="contract">
    <h3>${icon('shield-check',17)} 入口契约 <code>${esc(c.entry)}</code></h3>
    ${v?`<p>${esc(v.intent)}</p><div class="result ${esc(v.state)}">${v.variant?esc(v.variant)+' · ':''}${label[v.state]||'待核实'}
    ${v.results?'<span>'+v.results.filter(x=>x==='pass').length+' / '+v.assertions.length+' 项通过</span>':''}</div>
    ${v.reason?'<p>'+esc(reason[v.reason]||v.reason)+'</p>':''}
    ${v.results?.includes('fail')?`<p>未通过的断言　${v.assertions.filter((_,i)=>v.results[i]==='fail').map(esc).join('、')}</p>`:''}
    ${v.measurements?.map((pair,i)=>pair?`<p><code>${esc(v.assertions[i])}</code>　预期 ${esc(pair[0])}，实际 ${esc(pair[1])}</p>`:'').join('')??''}
    <small>受保护测试</small><code>${esc(v.test)}</code>`:''}
    ${changed?`<small>已批准的声明</small><code class="expected">${esc(c.expected)}</code>`:''}
    ${c.expected?`<small>${changed?'本次声明':'已核对声明'}</small><code class="${changed?'observed':''}">${esc(c.signature||'无法确认')}</code>`:''}
    </div>`
}
function dependencyCard(dep) {
  return `<div class="pad"><h3>依赖证据</h3>${(dep.path??[dep]).map(p=>
    sourceBtn(p,(mod(p.from)?.title||p.from)+' → '+(mod(p.to)?.title||p.to),p.file+':'+p.line+' · '+p.via)).join('')}</div>`
}
function changeImpact() {
  const reach=pr?.impact?.find(i=>i.variant===m.variant)
  if(!reach || !m.contracts?.length)return ''
  const files=new Set([...reach.before.rows,...reach.after.rows].map(r=>r.file))
  const ids=new Set([...reach.before.entities,...reach.after.entities])
  const checks=m.contracts.filter(c=>ids.has(c.entity) && c.verification)
  if(!files.size)return ''
  return `<div class="reach"><strong>影响范围</strong>　${files.size} 个相关文件 · ${ids.size} 个实体
    ${checks.map(c=>`<p>建议复测 <code>${esc(c.verification.test)}</code></p>`).join('')}</div>`
}
function policyEffects(diff){
  if(!diff)return ''
  const size=5
  const names={widened:'放宽',narrowed:'收紧',changed:'变更'}
  const {counts,rows,baselineOnly}=diff
  const pages=Math.ceil(rows.length/size)
  const cell=v=>v===null?'—':v===true?'是':v===false?'否':esc(v)
  const effect=row=>{
    const {kind,subject,before,after}=row
    const meaning=v=>['ownerScope','root','owner'].includes(kind)&&v?title(v):cell(v)
    const state=before===null&&after===null?'':`<span class="change-state">${meaning(before)} → ${meaning(after)}</span>`
    return `<li><span class="delta ${esc(row.effect)}">${names[row.effect]}</span>
      <div>${esc(row.label)} <code>${esc(subject)}</code>${state}</div></li>`
  }
  const example=diff.examples?.map(id=>allIssues[issuesById.get(id)]).find(d=>d&&fileNum(d.file)>=0)
  return `<div class="policy-effects">
    <div class="proof-head"><strong>放宽 ${counts.widened}　收紧 ${counts.narrowed}　其他 ${counts.changed}</strong>
    ${pager(policyPage,pages,'policyPage')}</div>
    <ul>${rows.slice(policyPage*size,(policyPage+1)*size).map(effect).join('')}</ul>
    ${baselineOnly?`<div class="delta-note">有 ${baselineOnly} 条基线诊断未出现在候选结果中。
      ${example?`<button data-act="source:${fileNum(example.file)}:${example.line}:${example.column}">${example.variant?esc(example.variant)+' · ':''}查看 ${esc(example.file)}:${example.line} ${icon('arrow-up-right',14)}</button>`:''}</div>`:''}
    ${diff.omitted||diff.pairsOmitted?`<small>${diff.omitted?'另有 '+diff.omitted+' 项未列出。':''}${diff.pairsOmitted?'模块组合过多，未逐对比较。':''}请核对完整规则。</small>`:''}
    </div>`
}
let patchPage=0, fixedPage=0, policyPage=0, ruleFilter=filter||''
function changeIssue(index) {
  activeIssue=index
  patchPage=0
  const d=allIssues[index]
  if(d && !d.proposed && d.variant && d.variant!==m.variant) {
    showBuild(d.variant,'review',index,ruleFilter)
    $('.inspector').scrollIntoView({block:window.innerWidth<=960?'start':'nearest'})
    return true
  }
}
function chosenIssues(){
  const list=[]
  for(const [i,d] of allIssues.entries())if(!ruleFilter || d.rule===ruleFilter)list.push(i)
  return list
}
function diagnosticList(){
  const rows=chosenIssues()
  const page=Math.max(0,Math.floor(rows.indexOf(activeIssue)/pageSize))
  const counts=new Map()
  for(const d of allIssues)counts.set(d.rule,(counts.get(d.rule)||0)+1)
  const controls=allIssues.length<=pageSize?'':`<div class="proof-head filter">
    <select aria-label="筛选诊断"><option value="">全部诊断 (${allIssues.length})</option>${[...counts].map(([rule,n])=>
      `<option value="${esc(rule)}" ${ruleFilter===rule?'selected':''}>${esc(rule)} (${n})</option>`).join('')}</select>
    ${pager(page,Math.ceil(rows.length/pageSize),'issuePage')}</div>`
  return controls+rows.slice(page*pageSize,(page+1)*pageSize).map(i=>{
    const d=allIssues[i]
    const context=allIssues.length>1||d.variant?`<small>${d.variant?esc(d.variant)+' · ':''}${esc(d.file)}:${d.line}:${d.column}</small>`:''
    const badge=d.proposed?'候选':retained.has(d.id)?'保留':d.status==='unknown'?'待核实':'违规'
    return `<button class="issue ${i===activeIssue?'chosen':''}" aria-pressed="${i===activeIssue}" data-act="issue:${i}">
      ${icon('circle-alert')}<strong>${badge}</strong>
      <span>${esc(diagnosticText(d))}${context}</span>${icon('chevron-right')}</button>`
  }).join('')
}
function resolvedList(){
  const rows=pr?.fixed
  if(!rows?.length)return ''
  const pages=Math.ceil(rows.length/pageSize)
  const head=pages>1?`<div class="proof-head resolved"><h3>已修复 <em>${rows.length}</em></h3>${pager(fixedPage,pages,'fixedPage')}</div>`:''
  return head+rows.slice(fixedPage*pageSize,(fixedPage+1)*pageSize).map(d=>
    `<p>已修复 · ${d.variant?esc(d.variant)+' · ':''}${esc(d.file)}:${d.line}　${esc(diagnosticText(d))}</p>`).join('')
}
function otherPatches(current){
  if(!pr?.patches.length)return ''
  const rest=pr.patches.map((p,i)=>p===current?-1:i).filter(i=>i>=0)
  if(!rest.length)return ''
  const pages=Math.ceil(rest.length/12)
  patchPage=Math.min(patchPage,pages-1)
  return `<div class="proof-head other"><h3>其他变更 <em>${rest.length}</em></h3>
    ${pager(patchPage,pages,'patchPage')}</div>`+rest.slice(patchPage*12,(patchPage+1)*12).map(i=>
      `<details class="pad" data-patch="${i}"><summary>${esc(pr.patches[i].file)}</summary></details>`).join('')
}
listen(app,'toggle',event=>{
  const el=event.target
  if(!el.matches('details[data-patch]'))return
  if(el.open && !el.querySelector('.diff'))el.insertAdjacentHTML('beforeend',diff(pr.patches[el.dataset.patch]))
  if(!el.open)el.querySelector('.diff')?.remove()
},true)
function reviewPage(kind,page){
  if(kind==='issuePage'){
    if(changeIssue(chosenIssues()[page*pageSize]??0))return
  }
  if(kind==='patchPage')patchPage=page
  if(kind==='fixedPage')fixedPage=page
  if(kind==='policyPage')policyPage=page
  draw()
  const target=kind==='patchPage'?'.other':kind==='fixedPage'?'.resolved':kind==='policyPage'?'.policy-effects':'.filter'
  const focus=$(target+' .pagination button:not(:disabled)')||$(target+' select')
  focus?.focus({preventScroll:true})
  if(focus)focus.scrollIntoView({block:'nearest'})
}
