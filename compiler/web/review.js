// Keep totals and diagnostic indices global. Paginate only what is presented.
const pageSize=20
let patchPage=0, fixedPage=0, ruleFilter=filter||''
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
  draw()
  const target=kind==='patchPage'?'.other':kind==='fixedPage'?'.resolved':'.filter'
  const focus=$(target+' .pagination button:not(:disabled)')||$(target+' select')
  focus?.focus({preventScroll:true})
  if(focus)focus.scrollIntoView({block:'nearest'})
}
