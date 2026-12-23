// Exact source locations keep a passed argument separate from a nested call
// on the same line. The indexes belong only to the active build variant.
let inputIndex, effectGraph
const inputKey = (id,site)=>JSON.stringify([id,site.file,site.line,site.column,site.end ?? site.line])
function functionInputs(id,site) {
  if (!p.functionInputs?.length) return []
  if (inputIndex?.projection!==p) {
    const rows = new Map()
    for (const input of p.functionInputs) {
      for (const key of new Set([input.from,input.target,inputKey(input.from,input)])) {
        if (!rows.has(key)) rows.set(key,[])
        rows.get(key).push(input)
      }
    }
    inputIndex = {projection:p,rows}
  }
  return inputIndex.rows.get(site ? inputKey(id,site) : id) ?? []
}

function evidenceList(rows,show) {
  const list = el('div','evidence-list')
  let offset = 0
  function more() {
    list.querySelector('.more')?.remove()
    for (const row of rows.slice(offset,offset+6)) list.append(show(row))
    offset += 6
    if (rows.length>offset) list.append(button('查看更多来源','text-link more',more,
      '查看更多 · 还有 '+(rows.length-offset)+' 项',icon('chevron-down')))
  }
  more()
  return list
}
function pathLabel(key) {
  const names = {self:'原路径',child:'拼接子路径',parent:'上级路径',derived:'派生路径未定',
    outside:'路径越出原目录',reset:'路径已重置'}
  return mark(tag(names[key] ?? key),'pathRelation',key)
}
function operandLine(operand,relations) {
  const objects = {file:'文件',directory:'目录',path:'路径'}
  const scopes = {node:'条目本身',contents:'内容',entries:'列举条目',ancestors:'含上级目录',
    subtree:'含子树',unknown:'范围未定'}
  const roles = {source:'源',destination:'目标',backup:'备份'}
  return mark(el('div','wrap',operand.role && tag(roles[operand.role]),
    tag(objects[operand.object]+' · '+scopes[operand.action]),relations?.map(pathLabel)),
    'operand',operand.action)
}
function contractLine(contract) {
  const basis={field:'字段',index:'下标',intrinsic:'内置操作',protocol:'接口约定'}
  const role={source:'来源',destination:'写入目标',receiver:'接收者'}
  const result={membership:'返回是否存在',previous:'返回先前的值'}
  return mark(el('div','wrap',tag(basis[contract.basis]+' · '+role[contract.role]),
    contract.method && el('small','mono',contract.method),
    contract.result && tag(result[contract.result])),'operandRole',contract.role)
}
function transferSite(step) {
  const labels = {argument:'传入实参',decorate:'装饰函数',default:'默认参数',store:'写入登记表',result:'返回值',
    replace:'方法替换'}
  if (step.channel==='iterator') return el('div','wrap',tag('生成器函数体'),siteLink(step,false,true))
  const slot = Number.isInteger(step.index) ? '第 '+(step.index+1)+' 个参数' : step.index
  const selected = typeof step.selected==='boolean' ? (step.selected?'键已匹配':'键未确定') : null
  return el('div','wrap',tag(labels[step.kind] ?? step.kind),slot && el('small','mono',slot),
    step.viaResult && el('small','','同一调用的返回来源'),
    step.pathRelation && pathLabel(step.pathRelation),
    selected && el('small','',selected),siteLink(step,false,true))
}
function inputEvidence(id,site) {
  const inputs = functionInputs(id,site)
  if (!inputs.length) return null
  return section('函数值传递 · '+inputs.length,
    el('p','subtle','静态证据仅说明函数被传入或装饰，不能据此判定函数已执行。'),
    evidenceList(inputs,s=>mark(el('div','transfer',transferSite(s),
      linkedRow(s.kind==='decorate'?'被装饰函数':s.declared?'声明候选':'传入的函数',s.target),
      s.callee && linkedRow('接收函数',s.callee),s.from!==id && row('传递位置',s.from)),'inputKind',s.kind)))
}
function flowEvidence(u,compact) {
  const flow = u.evidence.flow
  const gaps = missingInputs(flow ?? u.evidence,compact)
  if (!['invoke','receiver'].includes(flow?.role)) return gaps
  const receiver = flow.role==='receiver'
  const body = mark(section((receiver?'接收者来源':'函数值来源')+' · 开放候选',
    el('p','subtle',flow.callback?'操作可能调用这个函数实参。是否执行取决于运行时的接收者和数据。':
      flow.consumption==='await'?'此处等待异步结果。创建协程时无法确认其函数体已执行。':
      flow.consumption?.endsWith('enter')?'此处可能进入上下文。仅创建管理器无法确认其函数体已执行。':
      flow.consumption?'此处可能推进迭代器。创建或传递迭代器不代表函数体已运行。':
      receiver?'接收者的身份不能单独证明读取或写入。':'值传递可提供调用目标线索，实际调用仍需独立证据。'),
    evidenceList(flow.targets,id=>mark(linkedRow(receiver?'接收者候选':'调用候选',id),'flowTarget',id))),'flowRole',flow.role)
  if (flow.truncated) body.append(tag('只展示部分来源，候选集仍开放','amber'))
  if (flow.callback) {
    const {protocol,method,index,receiver,call} = flow.callback
    body.append(el('div','wrap',tag(protocol+'.'+method+' · 第 '+(index+1)+' 个实参'),siteLink(call,false,true)))
    if (receiver) body.append(linkedRow('回调接收者',receiver))
  }
  if (gaps) body.append(gaps)
  if (flow.operand) {
    body.append(operandLine(flow.operand,flow.pathRelation && [flow.pathRelation]))
    if (flow.pathReview) body.append(
      el('p','subtle','同一变量在其他操作中指向以下资源。此处的路径类型仍待确认。'),
      evidenceList(flow.pathReview,id=>linkedRow('须复核的资源',id)))
    if (flow.pathUses) {
      body.append(tag('路径类型依据 · '+flow.pathUseCount))
      if (!compact) body.append(evidenceList(flow.pathUses,s=>el('div','wrap',
        tag(s.object==='directory'?'目录用法':'文件用法'),el('small','mono',s.method),siteLink(s,false,true))))
      if (flow.pathUseCount>flow.pathUses.length) body.append(tag('仅展示部分依据','amber'))
      if (flow.unboundInputs && !flow.inputGaps) body.append(tag('输入或类型无法唯一确定','amber'))
    }
    if (!compact && flow.paths?.length) body.append(
      el('p','subtle','路径关系只说明代码中的构造方式。实际位置还取决于运行时参数和文件系统。'),
      evidenceList(flow.paths,p=>el('div','wrap',pathLabel(p.relation),el('small','mono',p.target))))
  }
  if (u.evidence.argumentSite) body.append(el('div','wrap',tag('资源实参'),siteLink(u.evidence.argumentSite,false,true)))
  if (flow.contract) body.append(contractLine(flow.contract))
  if (u.evidence.implicit==='previous-value') body.append(tag('更新前读取旧值'))
  if (u.evidence.implicit==='result-value') body.append(tag('使用操作返回的旧状态'))
  if (flow.effects?.length) body.append(evidenceList(flow.effects,e=>
    linkedRow('可能'+relation[e.kind]+' · '+e.method+(e.result?' 的返回值':''),e.target)))
  if (compact) {
    body.append(button('查看传递依据','text-link',()=>openIssue(u.id),'查看传递依据',icon('arrow-right',13)))
    return body
  }
  if (flow.steps.length) body.append(evidenceList(flow.steps,s=>mark(el('div','transfer',transferSite(s),
    row('所在位置',s.from),s.source && linkedRow('值来源',s.source),s.to && linkedRow('传递至',s.to)),'flowStep',s.kind)))
  if (flow.origins.length) body.append(el('details','origins',el('summary','','涉及的声明 · '+flow.origins.length),
    evidenceList(flow.origins,id=>linkedRow('来源',id,symbols.get(id) ?? flow.steps.find(s=>s.from===id)))))
  body.append(row('值传递摘要',flow.digest.slice(0,16)))
  return body
}
function missingInputs(evidence,compact) {
  if (!evidence.inputGaps) return null
  const {inputGapCount:count,inputGaps:sites}=evidence
  const labels={argument:'调用缺少实参依据',external:'外部形参来源未明',source:'实参来源未确认',
    result:'返回值来源未确认',path:'原路径已失去依据'}
  const title=tag('输入证据缺口 · '+count,'amber')
  if (compact) return title
  return mark(el('div','',title,el('p','subtle',evidence.unboundInputs ?
    '已知候选不能覆盖全部输入，只能保留部分声明。':'输入来源未确定，关闭此处需要人工复核。'),
    count>sites.length && el('small','','仅展示前 '+sites.length+' 处'),
    evidenceList(sites,s=>el('div','transfer',el('div','wrap',tag(labels[s.kind]),siteLink(s,false,true)),
      linkedRow(s.kind==='path'?'路径使用处':s.kind==='result'?'返回函数':Number.isInteger(s.index)?'第 '+(s.index+1)+' 个参数':s.index,s.owner),
      s.from!==s.owner && row('传入位置',s.from)))),'inputGaps',count)
}

// The explorer needs only outgoing calls and accesses. Names already come
// from the selected entry. Do not copy references or build an incoming index.
function entryEffects(args) {
  if (effectGraph?.symbols!==symbols) {
    const outgoing = new Map()
    for (const rows of [p.calls,p.accesses]) for (const e of rows) {
      if (!outgoing.has(e.from)) outgoing.set(e.from,[])
      outgoing.get(e.from).push(e.binding ? {...e,to:e.binding} : {...e,kind:'call'})
    }
    effectGraph = {symbols,outgoing,target:key=>key}
  }
  return offlineEffects(p,effectGraph,args)
}
function effectIssue(id) {
  const issue = uncertainties.get(id)
  if (!issue) return null
  return mark(button('查看复核详情 '+id,'text-link',()=>openIssue(id),
    statusLabels[issue.status],el('span','mono',id),icon('arrow-right',13)),'effectIssue',id)
}
function effectPath(path) {
  const condition = r=>el('div','wrap',tag(r.known?'实参匹配':'分支条件未定',r.known?'static':'amber'),
    r.target && tag('仅此候选','amber'),
    el('small','mono',typeof r.index==='number'?'第 '+(r.index+1)+' 个参数':'消息字段'),siteLink(r,false,true),
    el('small','mono','至 '+r.end+':'+r.endColumn+' 前'))
  return el('ol','effect-path',path.map(e=>{
    const candidate = e.provenance==='candidate'
    const source = candidate?'候选':e.provenance==='conditional'?'假设消费':provenance[e.provenance]
    return mark(el('li','',el('div','wrap',tag(source,candidate?'amber':e.provenance==='static'?'static':'violet'),
      el('b','',e.kind==='consume'?'执行延迟函数体':relation[e.kind]),siteLink(e,false,true),e.plugin && el('small','mono',e.plugin)),
      e.consumption && tag(({await:'等待异步结果',forward:'转交返回值',async:'异步迭代',enter:'进入上下文','async-enter':'异步进入上下文'})[e.consumption] ?? '消费迭代器','amber'),
      e.activation?.map(r=>el('div','wrap',tag(r.conditional?'候选返回值来源':'返回值来源'),siteLink(r,false,true),el('small','mono',r.to),
        r.conditions?.map(condition))),
      e.conditions?.map(condition),
      e.dispatchRanges?.map(r=>el('div','wrap',tag('候选分支','amber'),siteLink(r,false,true),
        el('small','mono','至 '+r.end+':'+r.endColumn+' 前'))),
      e.argumentSite && el('div','wrap',tag('资源实参'),siteLink(e.argumentSite,false,true)),
      e.operand && operandLine(e.operand,e.pathRelations),
      e.contract && contractLine({...e.contract,...(e.method && {method:e.method})}),
      e.implicit==='previous-value' && tag('更新前读取旧值'),
      e.implicit==='result-value' && tag('使用操作返回的旧状态'),
      el('div','wrap mono',el('span','',e.from),icon('arrow-right',13),el('span','',e.to)),
      e.bindingId && row('业务绑定',e.bindingId),effectIssue(e.uncertaintyId)),'step',e.provenance)
  }))
}
function effectItem(item,bySite) {
  const source = item.truth==='unknown'?'candidate':item.staticTruth==='true'?'static':'reviewed'
  const labels = {candidate:'仅候选',static:'静态',reviewed:'依赖裁决'}
  const status = {candidate:'amber',static:'static',reviewed:'violet'}
  const terminal = item.path.at(-1)
  const summary = el('summary','',tag(relation[item.kind],source==='candidate'?'amber':item.kind==='write'?'owner':''),
    el('strong','mono',item.binding),tag(labels[source],status[source]),el('small','',item.path.length+' 步'),
    bySite && el('small','mono',terminal.file.split('/').at(-1)+':'+terminal.line+':'+terminal.column),
    item.diagnosticCount && tag('规则命中 '+item.diagnosticCount,'red'))
  const card = mark(mark(el('details','effect-card',summary),'binding',item.binding),'proof',source)
  // Long witness chains and secondary evidence are expanded on demand.
  card.ontoggle = ()=>{
    if (!card.open || card.childElementCount>1) return
    if (item.owner) card.append(row('受保护实体',item.entity),row('负责模块',item.owner))
    if (item.location) card.append(linkedRow(item.location.kind==='file'?'文件路径来源':'目录路径来源',item.location.via))
    if (item.operands?.length>1) card.append(section('操作范围 · '+item.operands.length,
      item.operands.map(op=>operandLine(op,op.pathRelation && [op.pathRelation]))))
    if (item.slot) card.append(row('成员声明',item.slot.owner+'.'+item.slot.member))
    for (const d of item.diagnostics ?? []) {
      const finding = edgeDiagnostic({diagnostic:d.id})
      if (finding) card.append(mark(el('div','alert',finding.rule+' · '+finding.message,
        siteLink(finding)),'effectFinding',finding.id))
    }
    if (item.diagnosticCount>item.diagnostics?.length)
      card.append(button('查看规则结果','text-link',()=>openTab('rules'),'查看全部规则结果',icon('arrow-right',13)))
    card.append(effectPath(item.path))
    if (item.shorterPath) card.append(el('h3','','更短的裁决路径 · '+item.shorterPath.length+' 步'),effectPath(item.shorterPath))
  }
  return card
}
function effectBoundary(item) {
  const gap = {'parse-error':'解析失败','depth-limit':'已到查询深度上限','context-limit':'已到调用上下文上限','deferred-result':'返回值可能延迟执行'}
  const title = gap[item.kind] ?? item.kind
  const body = el('div','effect-boundary',el('div','wrap',el('strong','',title),siteLink(item,false,true),
    item.actor && tag(provenance[item.actor],'violet'),effectIssue(item.id)),
    item.from && el('span','mono',item.from),item.bindingId && row('业务绑定',item.bindingId))
  if (item.inputGapCount) body.append(missingInputs(item,true))
  if (item.contract) body.append(contractLine(item.contract))
  if (item.exclusion) {
    const {reason,kind,binding}=item.exclusion
    const label={direction:'读写方向不同','storage-domain':'存储类型不同','distinct-field':'同一类型的不同字段'}
    body.append(mark(el('div','',tag('本次排除 · '+label[reason],'static'),linkedRow(relation[kind],binding)),
      'exclusion',reason))
  }
  if (item.operand) body.append(operandLine(item.operand,item.pathRelation && [item.pathRelation]))
  if (item.kind==='deferred-result') {
    const why = {forward:'转交的返回值',sync:'迭代时执行',async:'异步迭代时执行',await:'等待时执行',
      enter:'进入上下文时执行','async-enter':'异步进入上下文时执行'}
    body.append(linkedRow(why[item.consumption],item.to),
      el('p','subtle','当前路径仅返回该值。后续消费可能触发的读写需要另行查看。'))
  }
  if (item.path.length) {
    const path = el('details','origins',el('summary','','到达路径 · '+item.path.length+' 步'))
    path.ontoggle = ()=>{if (path.open && path.childElementCount===1) path.append(effectPath(item.path))}
    body.append(path)
  }
  return body
}
function effectExplorer(id) {
  const controls = el('div','wrap')
  const results = el('div','')
  const panel = mark(section('可达读写',controls,results),'effects',id)
  let view = 'confirmed', kind, binding, groupBy = 'resource', offset = 0
  const grouping = select('读写分组',[['resource','按资源汇总'],['operation','按读写位置展开']],groupBy,v=>{
    groupBy = v
    show(view)
  })
  const filter = select('读写类型',[['','全部读写'],['write','写入'],['read','读取']],'',v=>{
    kind = v || undefined
    show(view)
  })
  // Include declarations without any known use. Choosing from returned
  // paths alone would make a negative query impossible.
  const choices=p.symbols.filter(s=>s.kind==='state' || s.kind==='resource')
  const resource = select('目标资源',[['','全部资源'],...choices.map(s=>[s.id,s.id])],'',v=>{
    binding = v || undefined
    show(view)
  })
  function show(next,index=0) {
    view = next
    offset = index
    const result = entryEffects({start:id,view,kind,binding,groupBy,offset,limit:8})
    const {counts,items,total,nextOffset} = result
    const access = view==='confirmed' || view==='possible' || view==='deferred'
    const options = {confirmed:'已确认',possible:'候选路径',frontiers:'未确认位置',assumptions:'裁决依据'}
    if (effectGraph.returned?.has(id)) options.deferred = '消费返回值后'
    controls.replaceChildren(...Object.entries(options).map(([key,label])=>{
      const b = mark(button(label,'filter'+(key===view?' on':''),()=>show(key),label,
        counts[key]!==undefined && el('span','small-number',counts[key])),'effectView',key)
      b.setAttribute('aria-pressed',key===view)
      return b
    }))
    if (access || view==='frontiers') controls.append(filter)
    if (access) controls.append(grouping)
    if (choices.length && view!=='assumptions') controls.append(resource)
    const messages = {
      confirmed:'有静态路径 '+counts.static+' 项，依赖裁决 '+(counts.confirmed-counts.static)+' 项。',
      possible:'每条路径都含有未确认的步骤。仍需核对入口能否到达这些读写位置。',
      deferred:'调用者继续迭代或等待返回值、进入相应上下文时，才可能触发这些读写。此视图不确认调用者已消费返回值。',
      frontiers:'这些位置可能影响分析的完整性，包含所有读写类型。',
      assumptions:'这些裁决可能影响入口的可达范围。每条读写路径单独标明所依赖的裁决。'
    }
    let text = messages[view]
    if (result.exclusions) {
      text+='其中 '+result.exclusions.total+' 处有证据表明与当前查询无关，仍保留在未确认位置。'
      if (result.truth==='false') text+=result.staticTruth==='false'?
        '静态证据已在分析范围内排除此项读写。':'排除此项读写依赖已生效的裁决。'
    }
    if (access && groupBy==='operation') text+='每个读写位置展示一条可达路径。'
    if (view==='confirmed' && !result.complete) text+='仍有未确认位置，不能排除其他读写。'
    if (counts.unmatchedReturns) text+='有 '+counts.unmatchedReturns+' 处转交缺少匹配的调用证据。'
    if (result.truncated || result.possibleTruncated || result.deferredTruncated) text+='查询深度或来源数量达到上限，结果可能不完整。'
    const empty = {confirmed:result.truth==='unknown'?'尚未确认匹配的读写':'当前分析范围内未发现匹配的读写',
      possible:'尚无可展示的候选路径',deferred:'尚未找到消费后可到达的读写路径',frontiers:'未发现待处理位置',assumptions:'未依赖裁决'}
    results.replaceChildren(el('p','summary',text),...(items.length ?
      items.map(access ? item=>effectItem(item,groupBy==='operation') : effectBoundary) : [el('p','subtle',empty[view])]))
    if (offset || nextOffset) results.append(el('div','wrap path-pages',
      offset>0 && button('上一页','text-link',()=>show(view,offset-8),icon('arrow-left',13),'上一页'),
      el('small','',(offset+1)+'–'+(offset+items.length)+' / '+total),
      nextOffset && button('下一页','text-link',()=>show(view,nextOffset),'下一页',icon('arrow-right',13))))
  }
  show(view)
  return panel
}

// A review may refer to a private helper or module initializer that does not
// have an entry card. Only query its paths when the reviewer opens this panel.
function scopeEffects(u) {
  const id = u.enclosing
  const init = id===u.site.file+'#<module>'
  if (!init && symbols.get(id)?.kind!=='function') return null
  const detail = mark(el('details','scope-effects',el('summary','',
    init ? '查看模块初始化时的读写' : '查看所在函数的读写')),'scopeEffects',id)
  detail.ontoggle = ()=>{
    if (detail.open && detail.childElementCount===1) detail.append(effectExplorer(id))
  }
  return detail
}
