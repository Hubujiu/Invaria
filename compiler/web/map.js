const statusLabels = {pending:'待处理',resolved:'已裁决',partial:'仅候选',dismissed:'已排除','confirmed-risk':'确认风险',escalated:'转人工',stale:'已过期'}
const scopes = {CRITICAL_PROTECTED:'受保护边界',CROSS_BOUNDARY:'跨模块',INTERNAL_CONTAINED:'模块内部',INACTIVE_OR_UNMODELED:'未启用或未建模'}
const actionLabels = {block:'阻断',review:'复核',warn:'告警',none:'已处理'}
const provenance = {static:'静态',ai:'AI',human:'人工',mixed:'AI 与人工'}
const relation = {call:'调用',write:'写入',read:'读取',import:'导入',reference:'引用',uncertainty:'待确认'}
const verdicts = {pass:'通过',blocked:'阻断',review:'需复核'}
const tabs = [
  ['map','network','架构地图'],['entries','route','功能入口'],['review','circle-help','复核队列'],
  ['rules','shield-check','规则结果'],['coverage','activity','分析覆盖'],
  ...(doc.review ? [['diff','git-compare','版本对照']] : [])
]
const unresolved = u => !['dismissed','resolved'].includes(u.status)
const short = id => id?.split('#').at(-1)
const locationText = site => site.file+':'+site.line+':'+site.column
let p,modules,symbols,capabilities,uncertainties,tab = 'map',selected,disconnect
let edgeFilter = 'all',stateFilter = 'all',scopeFilter = 'all',selectedEntry,selectedIssue,modFilter = 'all'
let zoom = 1, manualZoom = false
function build(variant) {
  p = doc.projections.find(b=>b.variant===variant) ?? doc.projections[0]
  modules = new Map(p.topology.modules.map(m=>[m.id,m]))
  symbols = new Map(p.symbols.map(s=>[s.id,s]))
  capabilities = new Map(p.capabilities.map(c=>[c.id,c]))
  uncertainties = new Map(p.uncertainties.map(u=>[u.id,u]))
  const owner = p.topology.modules.find(m=>m.owned.length)
  selected = {module:owner?.id ?? p.topology.modules[0]?.id}
  selectedEntry = owner?.entries.find(id=>p.entities.some(e=>e.targets.includes(id))) ?? p.capabilities[0]?.id
  selectedIssue = null
  edgeFilter = stateFilter = modFilter = scopeFilter = 'all'
  manualZoom = false
  document.title = doc.project+' · Invaria'
}
build('default')
function openTab(name) { tab = name; render() }
function openModule(id) { selected = {module:id}; openTab('map') }
function openEntry(id) { selectedEntry = id; modFilter = 'all'; openTab('entries') }
function openIssue(id) {
  selectedIssue = id
  stateFilter = scopeFilter = 'all'
  openTab('review')
}
function header() {
  const title = el('div','repo',icon('git-branch'),el('span','clip',doc.project))
  const search = button('搜索模块、入口或文件','searchbox',openSearch,icon('search'),el('span','','搜索模块、入口或文件'),el('kbd','','⌘ K'))
  const picker = doc.projections.length>1 ? select('构建变体',doc.projections.map(v=>[v.variant,v.variant]),p.variant,v=>{
    build(v);render()
  }) : null
  const approval = doc.review?.policy.requiresApproval && p.verdict==='pass'
  const verdict = approval ? 'review' : p.verdict
  const status = button(approval?'查看策略变更':'查看规则结果','verdict '+verdict,()=>openTab(approval?'diff':'rules'),
    icon(verdict==='pass'?'circle-check':'shield-alert'),verdicts[verdict])
  const navigation = el('nav','',tabs.map(([key,name,title])=>{
    const count = key==='review' ? p.uncertainties.filter(unresolved).length :
      key==='rules' ? p.diagnostics.filter(d=>d.action==='block').length : null
    const b = button(title,'tab '+(key===tab?'active':''),()=>openTab(key),icon(name,17),title,
      count ? el('span','counter '+(key==='rules'?'red':''),count) : null)
    if (tab===key) b.setAttribute('aria-current','page')
    return mark(b,'tab',key)
  }))
  return el('header','',el('div','brandbar',brand(),title,el('div','spring'),search,picker,status),navigation)
}
function render() {
  disconnect?.()
  const content = {map:graphPanel,entries:entryPanel,review:reviewPanel,coverage:coveragePanel,rules:rulesPanel,diff:diffPanel}[tab]()
  const foot = el('footer','',icon('git-branch',13),'快照 '+doc.snapshotSha.slice(0,12),el('span','divider'),
    doc.generationId ? '世代 '+doc.generationId:'版本对照',el('span','spring'),'本地静态分析',el('span','divider'),'Schema v3')
  app.replaceChildren(header(),content,foot)
  app.dataset.page = tab
  document.querySelector('nav .active')?.scrollIntoView({block:'nearest',inline:'nearest'})
}
function modal(cls,title,content) {
  document.querySelector('dialog')?.remove()
  const d = el('dialog',cls)
  d.setAttribute('aria-label',title)
  const close = button('关闭','icon-btn',()=>d.close(),icon('x',19))
  d.append(el('div','dialog-title',el('strong','clip',title),close),content)
  d.onclick = event=>{if (event.target===d) d.close()}
  d.onclose=()=>d.remove()
  document.body.append(d)
  d.showModal()
  return d
}
function openSearch() {
  const input = el('input','search-input')
  input.placeholder = '输入模块名、符号、文档关键词或文件路径'
  const list = el('div','results')
  const dialog = modal('search-dialog','快速查找',el('div','search-body',input,list))
  function fill() {
    const query = input.value.trim().toLowerCase()
    const rows = []
    function add(kind,title,detail,fn) {
      if (rows.length>=50 || !(title+' '+detail).toLowerCase().includes(query)) return
      rows.push(button(title,'search-item',()=>{dialog.close();fn()},tag(kind),el('span','clip',title),el('small','clip',detail)))
    }
    for (const m of modules.values()) add('模块',m.id,m.summary,()=>openModule(m.id))
    for (const c of capabilities.values()) add('入口',c.name,c.id+' '+c.summary,()=>openEntry(c.id))
    for (const s of symbols.values()) if (!capabilities.has(s.id)) add('符号',s.name,s.id,()=>openSource(s))
    for (const f of p.files) add('文件',f.file,f.language||'',()=>openSource({file:f.file,line:1,column:1}))
    list.replaceChildren(...(rows.length?rows:[blank('没有匹配项')]))
  }
  input.oninput = fill
  input.onkeydown = e=>{if (e.key==='Enter') list.querySelector('button')?.click()}
  fill()
  input.focus()
}
window.addEventListener('keydown',e=>{
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase()==='k' || e.key==='/' && !document.querySelector('dialog')) {
    e.preventDefault()
    openSearch()
  }
})
