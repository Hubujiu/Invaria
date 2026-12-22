function entryPanel() {
  const entries = p.capabilities.filter(c=>modFilter==='all'||c.module===modFilter)
  const current = entries.find(c=>c.id===selectedEntry) ?? entries[0]
  const filter = select('模块',[['all','全部模块'],...[...modules].map(([id])=>[id,id])],modFilter,v=>{modFilter=v;render()})
  const list = el('div','side-list',heading('功能入口',entries.length+' 个入口'),filter,entries.map(c=>
    mark(button(c.name,'pick '+(current===c?'chosen':''),()=>{selectedEntry=c.id;render()},
      el('div','inline',icon('route'),el('b','mono clip',c.name),el('span','spring'),c.uncertainFrontiers.length?tag('? '+c.uncertainFrontiers.length,'amber'):null),
      el('small','clip',(c.module??'未归属')+' · '+start(c.site))),'entry',c.id)))
  const detail = el('article','article')
  if (current) {
    const c=current
    detail.append(el('div','micro-title','入口声明',tag(c.module??'未归属')),el('h1','mono',c.name),el('p','',c.summary),
      ...(c.signature && c.signature!==c.summary ? [el('pre','code',c.signature)]:[]),siteLink(c.site,false,true))
    const calls = c.calls.map(i=>segment(p.calls[i])), effects = c.effects.map(i=>segment(p.accesses[i]))
    detail.append(section('已确认调用 · '+calls.length,calls.length?el('div','chain',calls):blank('这里没有已确认的下游调用')),
      section('资源读写 · '+effects.length,effects.length?el('div','chain',effects):blank('这里没有静态可确认的资源读写')),
      section('未确认位置 · '+c.uncertainFrontiers.length,c.uncertainFrontiers.length ?
        c.uncertainFrontiers.map(id=>issueLink(uncertainties.get(id))):blank('未发现待处理位置')))
  } else detail.append(blank('没有匹配的入口'))
  return el('main','split',list,detail)
}
function reviewPanel() {
  const rows = p.uncertainties.filter(u=>(stateFilter==='all'||stateFilter===u.status) && (scopeFilter==='all'||scopeFilter===u.scope))
  const priority = {block:0,review:1,warn:2,none:3}
  rows.sort((a,b)=>priority[a.action]-priority[b.action])
  const selected = rows.find(u=>u.id===selectedIssue) ?? rows[0]
  const state = select('处理状态',[['all','全部状态'],...Object.entries(statusLabels)],stateFilter,v=>{stateFilter=v;render()})
  const scope = select('作用域',[['all','全部范围'],...Object.entries(scopes)],scopeFilter,v=>{scopeFilter=v;render()})
  const container = el('div','side-list',heading('复核队列',rows.length+' 个位置'),el('div','wrap',state,scope))
  const body = el('div','')
  let loaded = 0
  function more() {
    body.querySelector('.more')?.remove()
    for (const u of rows.slice(loaded,loaded+100)) {
      const row = button(u.reason.summary,'pick '+(u===selected?'chosen':''),()=>{
        selectedIssue=u.id
        for (const b of body.querySelectorAll('.chosen')) b.classList.remove('chosen')
        row.classList.add('chosen')
        panel.replaceChildren(issueDetail(u))
        panel.scrollTop=0
        if (innerWidth<700) panel.scrollIntoView()
      },el('div','inline',tag(statusLabels[u.status],u.status),el('b','mono clip',u.kind),el('span','spring'),
        tag(actionLabels[u.action],u.action)),el('small','clip',locationText(u.site)))
      body.append(mark(row,'issue',u.id))
    }
    loaded+=100
    if (loaded<rows.length) body.append(button('加载更多','more list-row',more,'加载更多'))
  }
  const panel = el('article','article',selected?issueDetail(selected):blank('没有匹配的复核位置'))
  more()
  container.append(body)
  return el('main','split review',container,panel)
}
function rulesPanel() {
  const body = el('div','sheet',heading('规则结果',p.diagnostics.length+' 条记录  ·  '+verdicts[p.verdict]))
  const issues = [...p.diagnostics].sort((a,b)=>({block:0,review:1,warn:2})[a.action]-({block:0,review:1,warn:2})[b.action])
  if (!issues.length) body.append(blank('没有规则违规或复核提示'))
  let n = 0
  function more() {
    body.querySelector('.more')?.remove()
    for (const d of issues.slice(n,n+100)) body.append(mark(el('div','finding',tag(actionLabels[d.action],d.action),
      el('div','finding-info',el('b','mono',d.rule),el('p','',d.message),siteLink(d,false,true)),tag(provenance[d.provenance]),
      d.uncertaintyId ? button('复核','text-link',()=>openIssue(d.uncertaintyId),'详情',icon('chevron-right')):null),'finding',d.id))
    n+=100
    if (n<issues.length) body.append(button('加载更多','more list-row',more,'加载更多'))
  }
  more()
  return el('main','plain',body)
}
function coveragePanel() {
  const c=p.coverage
  const groups = [['语言','language'],['框架','framework'],['链接器','linker']]
  const stats = [[c.files,'源码文件'],[p.calls.length,'调用关系'],[p.accesses.length,'读写位置'],
    [c.boundaries.length,'未建模边界'],[c.skipped.length,'条件跳过'],[c.parseErrors.length,'解析错误']]
  const sheet = el('div','sheet',heading('分析覆盖','已启用的插件、已识别的关系与静态分析盲区'),
    el('div','stats',stats.map(([value,name])=>el('div','',el('strong','',value),el('small','',name)))))
  const prog = el('div','',Object.entries(statusLabels).map(([key,name])=>row(name,c.statuses[key]??0)),
    row('AI 裁决',c.resolvedBy.ai??0),row('人工裁决',c.resolvedBy.human??0))
  sheet.append(el('div','two',section('处理进度',prog),section('作用域',
    Object.entries(scopes).map(([key,name])=>row(name,c.scopes[key]??0)),row('未建模文件',c.unmodeled.length))))
  for (const [name,kind] of groups) {
    const plugins = c.plugins.filter(pl=>pl.kind===kind).sort((a,b)=>b.active-a.active)
    const unit = kind==='linker'?'关系':'文件'
    const lines = plugins.map(pl=>el('div','plugin-line',el('b','mono',pl.id),
      el('small','clip',(pl.languages??pl.domains??[]).join(' · ')),
      el('span','spring'),tag(!pl.enabled?'已停用':pl.active+' '+unit,pl.active?'owner':'')))
    sheet.append(section(name+'插件 · '+plugins.length,lines))
  }
  if (c.skipped.length) sheet.append(section('条件跳过区间',c.skipped.map(s=>el('div','kv',siteLink(s,false,true),'至第 '+s.end+' 行'))))
  if (c.unmodeled.length) sheet.append(section('未建模文件',c.unmodeled.map(file=>siteLink({file,line:1,column:1},false,true))))
  if (c.boundaries.length) sheet.append(section('未建模边界',c.boundaries.map(id=>issueLink(uncertainties.get(id)))))
  if (c.parseErrors.length) sheet.append(section('解析错误',c.parseErrors.map(e=>el('div','kv',siteLink(e.site),e.message))))
  return el('main','plain',sheet)
}
function diffPanel() {
  const diff=doc.review
  const sheet=el('div','sheet',heading('版本对照',diff.base.revision.slice(0,12)+'  →  '+diff.head.revision.slice(0,12)),
    el('div','wrap',tag('新增 '+diff.files.added.length+' 文件','owner'),tag('移除 '+diff.files.removed.length+' 文件','red'),
      tag('修改 '+diff.files.modified.length+' 文件')))
  if (diff.policy.changed) sheet.append(el('p','subtle','仓库策略已修改。提议的策略尚未生效，需独立复核。'))
  if (diff.policy.analysisChanged) sheet.append(el('p','subtle','分析配置已修改。两侧按基准配置分析，需独立复核。'))
  const groups = [['violationsAdded','新增违规'],['violationsRemoved','消除违规'],['uncertaintiesAdded','新增疑点'],
    ['uncertaintiesResolved','消除疑点'],['uncertaintiesEscalated','风险升级'],['resolutionsBecameStale','裁决过期']]
  const sections=groups.map(([key,label])=>{
    const base = ['violationsRemoved','uncertaintiesResolved'].includes(key)
    const list=diff[key].map(row=>el('div','change',el('div','inline',tag(row.variant),
      el('b','mono',row.rule??row.kind)),el('p','',row.message??row.reason),siteLink(row.site??row,base,true),
      !base && row.kind ? button('查看疑点','text-link',()=>{
        if (row.variant!==p.variant) build(row.variant)
        openIssue(row.id)
      },'查看详情',icon('chevron-right',14)):null))
    return mark(section(label+' · '+list.length,list.length?list:blank('没有变化')),'delta',key)
  })
  sheet.append(el('div','two',sections))
  return el('main','plain',sheet)
}
