const section = (title,...body)=>el('section','section',el('h3','',title),...body)
const row = (name,value)=>el('div','kv',el('small','',name),el('span','',value))
const start = site => site.file.split('/').at(-1)+':'+site.line
function openSource(site,base=false) {
  const source = (base?doc.baseSources:doc.sources)?.[site.file]
  if (typeof source!=='string') return
  // Render a window around a hit even on a generated file with millions
  // of lines. The complete snapshot remains available in the export.
  const code = el('div','source-code')
  const index = lineIndex(source)
  const begin = Math.max(1,site.line-45), end = Math.min(index.count,site.line+85)
  let focused
  for (let i=begin;i<=end;i++) {
    const highlight = i===site.line
    const {begin:start,stop} = index.span(i)
    const left = Math.max(start,start+(highlight?site.column:1)-400)
    const right = Math.min(stop,left+1600)
    const content = (left>start?'…':'')+source.slice(left,right)+(right<stop?'…':'')
    const line = el('div','source-line'+(highlight?' focus':''),el('span','line-no',i),el('span','line-text',content))
    if (highlight) focused=line
    code.append(mark(line,'line',i))
  }
  modal('source-dialog',(base?'基准 · ':'')+locationText(site),code)
  focused?.scrollIntoView({block:'center'})
  if (site.column>80) code.scrollLeft=(Math.min(site.column,400)-28)*7.8
}
function siteLink(site,base=false,full=false) {
  if (!site?.file) return null
  const available = Object.hasOwn((base?doc.baseSources:doc.sources)??{},site.file)
  const label = full ? locationText(site):start(site)
  if (!available) return el('span','mono clip',label)
  return mark(button(locationText(site),'source-link',()=>openSource(site,base),icon('file-code',14),
    el('span','clip',label),icon('arrow-up-right',13)),'source',locationText(site))
}
function entryLink(id) {
  const c=capabilities.get(id)
  if (!c) return null
  return mark(button(c.name,'list-row',()=>openEntry(id),icon('route'),el('span','clip',c.name),
    el('span','spring'),c.uncertainFrontiers.length ? tag('? '+c.uncertainFrontiers.length,'amber'):null,icon('chevron-right',14)),'entry',id)
}
function witnessPaths(direct,shorter) {
  const list = el('details','origins',el('summary','',
    '静态路径 '+(direct.calls.length+1)+' 步 · 裁决路径 '+(shorter.calls.length+1)+' 步'))
  list.ontoggle = ()=>{
    if (!list.open || list.childElementCount>1) return
    for (const [name,path] of [['静态证据',direct],['更短的裁决路径',shorter]]) {
      const write = p.accesses[path.write]
      const steps = path.calls.map(i=>({...p.calls[i],kind:'call'}))
      list.append(el('h3','',name),effectPath([...steps,{...write,to:write.binding}]))
    }
  }
  return list
}
function entityEntry(e,i) {
  const path = e.paths[i], proof = e.proofs[i]
  const primary = path?.staticPath ?? path
  const entry = el('div','entity-entry',el('span','clip',e.entries[i]),icon('arrow-right',13),
    proof?.assumptions?.length ? tag('依赖假设','violet') : null,
    primary ? siteLink(p.accesses[primary.write]) : tag(proof?.truth==='false'?'未发现路径':'路径未闭合','amber'))
  return path?.staticPath ? el('div','',entry,witnessPaths(primary,path)) : entry
}
function moduleDetail(m) {
  const [,cls,label] = role(m)
  const entities = p.entities.filter(e=>e.owner===m.id || e.storage===m.id)
  const ordered = new Set([...entities.flatMap(e=>e.targets).filter(id=>m.entries.includes(id)),...m.entries])
  const links = p.topology.dependencies.filter(d=>d.from===m.id || d.to===m.id)
  const summary = el('div','detail-top',el('div','micro-title','模块详情',tag(label,cls)),
    el('h2','object-title',roleIcon(m),m.id),el('p','summary',m.summary),
    el('div','mini-stats',[[m.files.length,'文件'],[m.entries.length,'入口'],[m.confirmed,'确认关系'],[m.pending,'待复核']].map(
      ([value,key])=>el('div','',el('strong','',value),el('small','',key)))))
  const card = el('div','detail',summary)
  if (entities.length) card.append(section('受保护实体',entities.map(e=>el('div','entity',
    el('div','inline',icon('database'),el('b','mono',e.id),el('span','spring'),tag(e.owner===m.id?'负责写入':'存储绑定','owner')),
    el('p','mono clip',e.binding),e.targets.map((id,i)=>entityEntry(e,i))))))
  if (ordered.size) card.append(section('功能入口 · '+ordered.size,[...ordered].map(entryLink)))
  if (m.pending) card.append(section('待复核 · '+m.pending,p.uncertainties.filter(u=>u.module===m.id && unresolved(u)).map(issueLink)))
  if (links.length) card.append(section('相邻模块',links.map(d=>{
    const dest = d.from===m.id?d.to:d.from
    return button(dest,'list-row',()=>openModule(dest),icon(d.from===m.id?'arrow-right':'arrow-left'),
      el('span','clip',dest),el('span','spring'),el('small','',d.sites+' 个位置'))
  })))
  card.append(section('代码与框架',el('div','wrap',m.languages.concat(m.frameworks).map(id=>tag(id))),
    m.layer ? row('架构层',m.layer):null,m.files.map(file=>siteLink({file,line:1,column:1},false,true))))
  return card
}
function issueLink(u) {
  const actor = u.resolution?.provenance.actor
  const label = actor && ['resolved','confirmed-risk','dismissed'].includes(u.status) ? provenance[actor] : '?'
  return mark(button(u.reason.summary,'list-row',()=>openIssue(u.id),tag(label,label==='?'?'amber':'violet'),
    el('span','clip',u.kind),el('span','spring'),el('small','',start(u.site))),'issue',u.id)
}
// Entry cards use the original access objects. Reuse the projection's
// target-specific diagnostic even when two writes share a source location.
const diagnosticIndexes = new WeakMap()
function edgeDiagnostic(edge) {
  if (!edge.diagnostic && edge.kind!=='write') return
  let index = diagnosticIndexes.get(p)
  if (!index) {
    index = new Map(p.diagnostics.map(d=>[d.id,d]))
    for (const e of p.topology.edges) if (e.kind==='write' && e.diagnostic)
      index.set(p.accesses[e.index],index.get(e.diagnostic))
    diagnosticIndexes.set(p,index)
  }
  return index.get(edge.diagnostic ?? edge)
}
function segment(edge) {
  const target = edge.target ?? edge.to ?? edge.binding
  const kind = edge.kind ?? 'call'
  const u = uncertainties.get(edge.uncertaintyId)
  const item = mark(el('div','segment',el('div','inline',tag(relation[kind],kind==='write'?'owner':''),
    el('strong','mono clip',short(edge.from) || edge.source),icon('arrow-right',13),
    el('strong','mono clip',short(target)||'？')),el('div','inline',siteLink(edge),el('span','spring'),
      tag(provenance[edge.provenance] ?? '静态',edge.provenance==='static'?'':'violet'))),'provenance',edge.provenance)
  if (u) item.append(resolutionInfo(u),button('查看复核详情','text-link',()=>openIssue(u.id),'复核详情',icon('arrow-right',13)))
  if (edge.proof?.origin) item.append(el('div','inline','展开自',siteLink(edge.proof.origin)))
  const d = edgeDiagnostic(edge)
  if (d) item.append(el('div','alert',d.rule+' · '+d.message))
  return item
}
function edgeDetail(g) {
  const first = g.edges[0]
  const title = g.source+' → '+(g.dest??'未知目标')
  return el('div','detail',el('div','detail-top',el('div','micro-title','关系证据',
    tag(graphFilters.find(([key])=>key===g.mode)[1],g.mode)),
    el('h2','mono',title),el('p','summary',g.edges.length+' 个位置'),button('返回模块','text-link',()=>openModule(first.source),icon('arrow-left',15),'返回模块')),
    section('来源与证据',g.edges.map(e=>e.kind==='uncertainty' ? issueDetail(uncertainties.get(e.uncertaintyId),true) :
      segment({...e,proof:({call:p.calls,read:p.accesses,write:p.accesses,reference:p.references})[e.kind]?.[e.index]?.proof}))))
}
function resolutionInfo(u) {
  const r = u.resolution
  if (!r) return null
  const actor = provenance[r.provenance.actor]+(r.provenance.actorId?' · '+r.provenance.actorId:'')
  const binding = r.business
  const evidence = ref => {
    const site = symbols.get(ref) ?? (Object.hasOwn(doc.sources,ref) ? {file:ref,line:1,column:1} : null)
    return el('div','kv',el('span','mono',ref),site ? siteLink(site) : tag('当前版本未找到','amber'))
  }
  const reasons = {
    'code-changed':'包围代码已变化',
    'dependency-changed':'直接依赖已变化',
    'review-superseded':'最新独立复核未确认原提案',
    'business-evidence-changed':'业务依据或直接调用方已变化',
    'binding-changed':'业务绑定已修改、移除或无法唯一匹配'
  }
  return el('div','decision '+(u.status==='stale'?'stale':''),
    el('div','inline',el('strong','',actor),tag(statusLabels[u.status],u.status==='stale'?'amber':'violet')),
    el('p','',r.rationale),
    binding && el('div','binding',row('业务绑定',binding.id),
      binding.analysis && el('div','',row('提议者',binding.analysis.proposer),
        row('独立复核者',binding.analysis.reviewer),
        el('strong','','采纳时的复核意见'),el('p','',binding.analysis.reviewRationale)),
      binding.condition && row('声明条件',JSON.stringify(binding.condition)),
      u.status==='partial' && el('p','','仅补充候选，未加入已确认关系。'),
      el('strong','',binding.complete?'绑定目标':'候选目标'),[...(r.supplementalFacts.calls ?? []),...(r.supplementalFacts.accesses ?? [])]
        .map(e=>evidence(e.to ?? e.binding)),el('strong','','业务依据'),binding.evidence.map(evidence)),
    el('small','mono','裁决时原文 '+r.boundCodeDigest.slice(0,14)+
      (r.boundAstDigest ? ' · 绑定语法结构 '+r.boundAstDigest.slice(0,14) : '')),
    r.staleReason ? el('p','',(reasons[r.staleReason] ?? '候选目标或签名已变化')+'，原补充关系已停用。'):null)
}
function linkedRow(label,value,site=symbols.get(value)) {
  return el('div','kv',el('small','',label),el('div','wrap linked-value',el('span','mono',value),siteLink(site)))
}
function storageEvidence(u) {
  const model = symbols.get(u.subject.targetSymbol)
  if (!model?.fileFields && !u.relatedResources?.length) return null
  const fields = model?.fileFields ?? []
  const names = id=>fields.filter(f=>f.storage===id).map(f=>model.name+'.'+f.name).join('、')
  const unknown = unresolved(u) && u.subject.effectBound==='may-write' && names(null)
  if (!u.relatedResources?.length && !unknown) return null
  const body = section('模型关联的存储 · 尚未确认访问')
  for (const id of u.relatedResources ?? []) {
    const store = symbols.get(id), config = store?.storageConfig
    const field = names(id)
    if (field) body.append(linkedRow('模型字段',field,model))
    for (const use of u.storageUses ?? []) if (use.storage===id)
      body.append(linkedRow('相关方法',use.from+' · '+use.method,symbols.get(use.from)))
    body.append(linkedRow('逻辑存储',id))
    if (store?.storageClass) body.append(linkedRow('存储类',store.storageClass))
    else if (store?.storageType) body.append(row('声明类型',store.storageType))
    if (config?.key) body.append(linkedRow('配置项',config.key,symbols.get(config.selectors.at(-1))))
    const implementations = new Set()
    if (config?.assignments.length) {
      body.append(el('p','subtle','源码列出了以下候选，运行时后端尚未确定。'))
      for (const choice of config.assignments) {
        body.append(linkedRow('后端候选',choice.path,choice))
        if (choice.symbol) implementations.add(choice.symbol)
      }
    }
    for (const provider of store?.storageProviders ?? []) implementations.add(provider.id)
    implementations.delete(store?.storageClass)
    for (const symbol of implementations) body.append(linkedRow('实现声明',symbol))
    if (config?.incomplete || store?.storageInputsIncomplete) body.append(el('div','wrap',
      config?.incomplete && tag('后端配置依据不完整','amber'),
      store?.storageInputsIncomplete && tag('存储实现依据不完整','amber')))
  }
  if (unknown) body.append(linkedRow('存储未确定',unknown,model))
  return body
}
function commandHint(text) {
  const copy = button('复制命令','icon-btn',async ()=>{
    try {
      await navigator.clipboard.writeText(text)
      copy.replaceChildren(icon('check'))
    } catch {
      const range = new Range()
      range.selectNodeContents(copy.previousElementSibling)
      const selection = window.getSelection()
      selection.removeAllRanges();selection.addRange(range)
    }
  },icon('copy'))
  return el('div','cmd',el('code','',text),copy)
}
function issueDetail(u,compact=false) {
  const children = el('div','issue-detail',el('div','inline',tag(statusLabels[u.status],u.status==='stale'?'amber':u.status),
    tag(scopes[u.scope]),tag(actionLabels[u.action],u.action)),el('h2','mono',u.kind),el('p','',u.reason.summary),
    siteLink(u.site,false,true),u.reason.expression ? el('pre','code',u.reason.expression):null,
    row('包围符号',u.enclosing),row('来源插件',u.plugin),row('影响范围',u.subject.effectBound))
  if (!compact) children.append(row('代码摘要',u.codeDigest.slice(0,16)),row('目标模块',u.targetModules.join(' · ') || '尚未确定'))
  if (u.scopeBeforeBinding) children.append(row('补充候选前的范围',scopes[u.scopeBeforeBinding]))
  if (u.scopeBeforeImports) children.append(row('计入导入模块前的范围',scopes[u.scopeBeforeImports]))
  if (u.scopeBeforeResources) children.append(row('关联文件资源前的范围',scopes[u.scopeBeforeResources]))
  if (u.scopeBeforeBoth) children.append(row('未关联文件资源和补充候选时的范围',scopes[u.scopeBeforeBoth]))
  if (u.subject.evaluation) children.append(row('求值操作',u.subject.evaluation))
  if (u.subject.receiverSymbol) children.append(linkedRow('求值接收者',u.subject.receiverSymbol))
  if (u.evidence.dispatchBlocked)
    children.append(el('p','subtle','此处的执行在首个可观察操作前等待。后续行为需要独立的触发依据。'))
  if (u.localReview) {
    const {files,missing,digest} = u.localReview
    children.append(row('本地复核文件',files+' 份 · '+digest.slice(0,16)),
      el('p','subtle',missing?'快照中缺少 '+missing+' 份依据。补齐前只能保留候选。':
        '复核文件仅在本地核对。两位分析者没有收到文件内容，完整结论需要人工确认。'))
  }
  for (const id of u.evaluationProviders ?? []) children.append(linkedRow('求值相关方法',id))
  children.append(...[flowEvidence(u,compact),inputEvidence(u.enclosing,u.site),storageEvidence(u),resolutionInfo(u),
    !compact && scopeEffects(u)].filter(Boolean))
  if (!compact && u.astDigest) children.append(row('语法结构',u.astDigest.slice(0,16)))
  if (!compact && u.dependencyDigest) children.append(row('直接依赖',u.dependencyDigest.slice(0,16)))
  if (u.evidence.symbolHints?.length) children.append(section('符号服务候选 · 需复核',
    u.evidence.symbolHints.map(h=>el('div','kv',el('span','mono clip',h.provider+' · '+h.symbolId),
      siteLink(symbols.get(h.symbolId))))))
  const candidates = u.evidence.candidates
  const ids = p.candidateSets?.[u.evidence.setDigest]
  const candidate = c => el('div','kv',el('span','mono clip',c.name),siteLink(c))
  const list = el('div','',candidates.map(candidate))
  if (candidates.length || !u.evidence.flow) children.append(el('h3','','候选集 · '+(ids?.length ?? candidates.length)+' · '+(u.evidence.candidateSetClosed?'闭合':'开放')),
    candidates.length ? list :
      el('p','subtle','尚无可定位的候选目标。'))
  if (ids?.length>candidates.length) {
    let offset = candidates.length
    const more = button('查看更多候选','text-link',()=>{
      for (const id of ids.slice(offset,offset+16)) list.append(candidate(symbols.get(id)))
      offset += 16
      if (offset>=ids.length) more.remove()
    },'查看更多候选',icon('chevron-down'))
    children.append(more)
  }
  if (u.evidence.origin) children.append(siteLink(u.evidence.origin,false,true))
  if (doc.review) {
    children.append(el('p','subtle','这是版本对照快照。请先同步所选版本，在对应世代复核。'))
    return mark(children,'detail',u.id)
  }
  children.append(el('h3','','复核命令'),commandHint('invaria uncertainty inspect '+u.id))
  if (u.resolution?.business?.analysis) {
    children.append(commandHint('invaria bindings reviews '+u.id))
    if (u.status==='stale') children.append(el('p','subtle','先核对复核记录，按需重新生成。重新生成会调用已配置的模型。'),
      commandHint('invaria bindings generate --ids '+u.id))
  }
  if (u.resolution?.business || u.localReview) children.append(commandHint('invaria bindings preview'))
  if (!compact) {
    const action = ['pending','stale','escalated'].includes(u.status) ? 'resolve':'reopen'
    if (u.resolution?.business && u.status==='stale')
      children.append(el('p','subtle','请先核对最新预览中的全部业务依据和目标，再使用预览返回的摘要重新批准。'),
        commandHint('invaria bindings import --review-digest "<reviewDigest>" --generation-id '+doc.generationId))
    else if (action==='resolve' && (u.subject.effectBound==='may-escape' || u.evidence.dispatchBlocked ||
      u.evidence.dispatchWindows || u.evidence.flow?.callback && !u.evidence.flow.targets.length))
      children.append(el('p','subtle','这里只能复核传递或触发条件。请在有独立执行依据的位置核对完整调用及读写。'))
    else children.append(commandHint('invaria uncertainty '+action+' '+u.id+(action==='resolve'?' --to "<symbol-id>"':'')+' --generation-id '+doc.generationId+' --rationale "<理由>"'))
    children.append(commandHint('invaria_uncertainty_inspect('+JSON.stringify({id:u.id})+')'))
  }
  return mark(children,'detail',u.id)
}
