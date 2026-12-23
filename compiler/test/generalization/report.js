(()=>{
'use strict'
const data = JSON.parse(document.querySelector('#data').textContent)
const app = document.querySelector('#app')
const tabs = {
  fourth:['第四批资源','read','多类业务资源与持久存储'],
  third:['第三批资源','read','新项目的资源读写'],
  unseen:['第二批资源','read','独立项目的资源读写'],resources:['第一批资源','read','存储入口的资源读写'],
  events:['事件分派','local','事件处理与调用'],routes:['路由注册','handler','注册入口和实际执行'],
  delegates:['回调传递','parameterPath','调用点与参数路径']
}
const metrics = {
  read:'读取资源',write:'写入资源',entry:'入口声明',readEndpoint:'读取末端位置',writeEndpoint:'写入末端位置',
  readMode:'读取的直接或间接路径',writeMode:'写入的直接或间接路径',
  readWithConsumption:'读取资源 · 含后续消费',writeWithConsumption:'写入资源 · 含后续消费',
  readWithConsumptionMode:'读取路径与末端 · 含后续消费',writeWithConsumptionMode:'写入路径与末端 · 含后续消费',
  readBySite:'逐处核对读取末端与路径',writeBySite:'逐处核对写入末端与路径',
  readBySiteWithConsumption:'逐处核对读取 · 含后续消费',writeBySiteWithConsumption:'逐处核对写入 · 含后续消费',
  externalAsLocal:'外部调用被认作本地',writeTarget:'写入目标',writeSite:'发生写入的位置',callback:'开放回调',
  constructor:'构造器',local:'本地调用目标',callbackTarget:'回调目标',handler:'处理器声明',referenceInside:'注册位置内的引用',
  plainEntry:'普通入口',registrationAsExecution:'注册被认作执行',wrappedEntry:'包装后的入口',
  parameterPath:'参数经过的具体调用点',assumedInvocation:'传参被认作调用',parameterTarget:'传参的目标声明',
  reviewLocal:'复核 · 本地目标',reviewExecution:'复核 · 执行',reviewTarget:'复核 · 参数目标'
}
const stages = {proposer:'提议',reviewer:'独立复核',draft:'草案'}
const words = {yes:'有',no:'无',unknown:'未知',initial:'初始化',disputed:'标注分歧'}
const answers = {partial:'部分草案',complete:'完整草案',agreed:'意见一致',disputed:'意见分歧',
  abstained:'未作判断',failed:'请求失败',negative:'否定意见',pending:'待审'}
const langs = {py:'Python',ts:'TypeScript',js:'JavaScript',go:'Go',java:'Java',cs:'C#',rs:'Rust'}
const cohorts = {calibration:'校准组',holdout:'留出组',unseen:'独立项目',third:'第三批项目',fourth:'第四批项目'}
const kinds = {candidate:'开放候选',confirmed:'确认命中',missed:'未覆盖',extra:'多余候选',correct:'未报负例',
  falsePositive:'错误确认',falseNegative:'错误完整排除',unknown:'未知',disputed:'标注分歧',initial:'初始化'}
const bad = new Set(['falsePositive','falseNegative'])
const warning = new Set(['missed','extra','disputed'])
const note = value=>el('p','note',value)
const metricName = key=>{
  const [name,who] = key.split('.')
  return (metrics[name] ?? name)+(who?' · '+(stages[who] ?? who):'')
}
function el(type,cls,...children) {
  const node = document.createElement(type)
  if (cls) node.className = cls
  for (const child of children.flat()) if (child!==undefined && child!==null && child!==false) node.append(child)
  return node
}
function picker(id,label,options,value,change) {
  const field = el('select')
  field.id = id
  for (const [key,title] of options) field.add(new Option(title,key))
  field.value = value
  field.onchange = ()=>change(field.value)
  return el('label','',label,field)
}
function pathAt(site) {
  return site.file+'#L'+site.line+(site.end>site.line?'-L'+site.end:'')
}
function link(project,site,label) {
  if (!site || !site.file) return null
  const a = el('a','',label ?? pathAt(site))
  a.target = '_blank'
  a.rel = 'noreferrer noopener'
  a.href = 'https://github.com/'+project.repo.split('/').map(encodeURIComponent).join('/')+
    '/blob/'+encodeURIComponent(project.rev)+'/'+site.file.split('/').map(encodeURIComponent).join('/')+
    '#L'+Number(site.line)+(site.end>site.line?'-L'+Number(site.end):'')
  return a
}
function status(item) {
  if (item.truth==='yes') return item.result==='absent' ? item.complete?'falseNegative':'missed' : item.result
  if (item.truth==='no') return {confirmed:'falsePositive',candidate:'extra',absent:'correct'}[item.result]
  return item.truth
}
function badge(key) {
  const color = bad.has(key)?'error':warning.has(key)?'warn':key==='candidate'?'maybe':
    ['confirmed','correct'].includes(key)?'ok':''
  return el('span','badge '+color,kinds[key] ?? key)
}
function raw(label,value) {
  return el('details','',el('summary','',label),el('pre','',JSON.stringify(value,null,2)))
}
function section(title,...body) {
  return el('section','',el('h3','',title),...body)
}
function showWitness(p,entry) {
  const {witness,endpoint,mode} = entry
  if (!witness) return []
  const [file,line,column,name] = witness.target
  return section('匹配依据',link(p,{file,line},name+' · '+file+'#L'+line+(column?' · 第 '+column+' 列':'')),
    witness.consumption && note('仅在调用者继续'+({sync:'迭代',async:'异步迭代',await:'等待',enter:'进入上下文','async-enter':'异步进入上下文'})[witness.consumption]+'时可能发生。'),
    ...witness.path.map(([file,line,column,kind,provenance],i)=>el('p','line',
      el('b','',String(i+1).padStart(2,'0')),link(p,{file,line}),el('small','',kind+' · '+provenance))),
    endpoint!==undefined && note('末端位置'+(endpoint?'相符':'未匹配')+' · 路径类型'+(mode?'相符':'未匹配')))
}
function detail(selected,current) {
  const panel = el('article','panel detail')
  if (!selected) {
    panel.append(note('没有符合条件的记录。'))
    return panel
  }
  const {p,item,site,batch} = selected
  const {resource,metric} = item
  const selection = row=>row.site===item.site && (!resource || !row.resource || row.resource===resource)
  const keys = p.primary.map((r,i)=>selection(r)?i:-1).filter(i=>i>=0)
  const references = (title,rows)=>section(title,keys.flatMap(i=>{
    const row = rows[i]
    return [row.resource && el('b','',row.resource),el('p','',row.reason),
      el('p','line',(row.evidence ?? []).map(s=>link(p,s))),raw('完整标注',row)]
  }))
  const paired = current.answers?.filter(r=>r.repo===p.repo && r.sites.includes(item.site)) ?? []
  const related = batch.flags.filter(f=>f.site===item.site)
  const terminal = resource && p.locations?.[resource]
  const rows = batch.rows.filter(r=>r.site===item.site)
  const target = item.target?.[3]
  panel.append(el('div','top',el('h2','',p.repo),badge(status(item))),
    el('div','line',link(p,site),el('small','',p.rev.slice(0,12))),
    el('p','',metricName(metric),' · 参考判断为',words[item.truth],resource?' · '+resource:target?' · '+target:''),
    item.truth==='yes' && item.complete && item.result==='absent' ? el('p','warntext','查询给出了完整否定，独立参考中存在该效果。') : '',
    ...[showWitness(p,item)].flat(),
    references('第一份源码标注',p.primary),references('独立复核',p.second))
  if (terminal) panel.append(section('资源声明',terminal.declarations.map(d=>el('p','',
    link(p,d,d.owner+'.'+d.member+' · '+d.file+'#L'+d.line),el('br'),d.reason)),
    terminal.limitations && note(terminal.limitations),raw('完整位置依据',terminal)))
  if (paired.length) panel.append(section('同位置的双路分析',paired.map(row=>el('div','',
    el('p','',answers[row.status] ?? row.status,' · ',row.bound),raw('上下文摘要与双方判断',row)))))
  panel.append(section('原始记录',raw('计分明细',item),raw('该位置的全部预测',rows),
    raw('入口及源码位置',site),related.length?raw('范围提示与排除项',related):null))
  return panel
}
let tab = 'unseen', metric = 'read', version = -1
let project = '', groupFilter = '', filter = '', search = ''
function setup() {
  const series = data[tab] ?? data.main
  const group = data[tab]?'resources':tab
  const projects = series.projects.filter(p=>p.group===group)
  if (version<0) version = series.runs.length-1
  const current = series.runs[version]
  const [title,,description] = tabs[tab]
  const nav = el('nav')
  for (const [key,[name,initial]] of Object.entries(tabs)) {
    const btn = el('button','',name)
    btn.dataset.tab = key
    btn.setAttribute('aria-pressed',String(key===tab))
    btn.onclick = ()=>{
      if (tab===key) return
      tab = key; metric = initial; version = -1
      project = groupFilter = filter = search = ''
      setup()
      app.querySelector('nav [aria-pressed="true"]').focus({preventScroll:true})
    }
    nav.append(btn)
  }
  const header = el('header','',el('div','frame',el('div','head',
    el('div','',el('span','brand','INVARIA  /  SEMANTICS'),el('h1','','跨项目语义验证')),
    el('div','seal',String(Object.values(data).reduce((n,s)=>n+s.projects.length,0))+' 个固定项目 · 离线证据')),nav))
  const names = Object.keys(current.groups[group].metrics)
  if (!names.includes(metric)) {metric = tabs[tab][1]; filter = ''}
  const inputs = el('input')
  inputs.type = 'search'
  inputs.placeholder = '文件、符号、资源'
  inputs.value = search
  inputs.oninput = ()=>{ search = inputs.value; refresh() }
  const ordered = names.sort((a,b)=>Number(!!a.includes('.'))-Number(!!b.includes('.')))
  const selector = el('div','wrap',
    picker('metric','核对指标',ordered.map(n=>[n,metricName(n)]),metric,v=>{metric=v;filter='';setup()}),
    picker('version','查看版本',series.runs.map((r,i)=>[String(i),r.name]),String(version),v=>{version=Number(v);setup()}))
  const criteria = [...new Set(projects.map(p=>p.lang))].map(l=>[l,langs[l]??l])
  if (new Set(projects.map(p=>p.cohort)).size>1) criteria.push(...[...new Set(projects.map(p=>p.cohort))].map(c=>[c,cohorts[c] ?? c]))
  const filters = el('div','filters',
    picker('project','项目',[['','全部项目'],...projects.map(p=>[p.repo,p.repo])],project,v=>{project=v;refresh()}),
    picker('subset','语言或分组',[['','全部语言与分组'],...criteria],groupFilter,v=>{groupFilter=v;refresh()}),
    picker('filter','结果状态',[['','全部状态'],['priority','待检查'],...Object.entries(kinds)],filter,v=>{filter=v;refresh()}),
    el('label','','搜索记录',inputs))
  const heading = el('div','top',el('div','',el('h2','',description),note(title+' · '+projects.length+' 个项目 · '+
    projects.reduce((n,p)=>n+p.sites.length,0)+' 个源码位置')),selector)
  const summary = el('div'), listing = el('div')
  const main = el('main','frame',heading,summary,filters,listing,el('footer','foot',
    note('每个项目均按固定提交读取 Git 对象。源码链接仅在点击时打开。双路分析使用隔离会话，不能替代人工审批。'),
    note('参考数据摘要'),el('code','',series.referenceDigest),note('当前预测摘要'),el('code','',current.digest)))
  app.replaceChildren(header,main)
  refresh()

  function records(round) {
    const result = []
    for (const [i,p] of series.projects.entries()) {
      if (p.group!==group || project && p.repo!==project ||
          groupFilter && p.cohort!==groupFilter && p.lang!==groupFilter) continue
      const batch = round.projects[i]
      for (const item of batch.items) {
        if (item.metric!==metric) continue
        const site = p.sites[item.site]
        const text = [p.repo,site.file,site.callee,site.path,site.callback,site.owner,site.name,
          item.resource,...(item.target ?? [])].join(' ').toLowerCase()
        if (search.trim() && !text.includes(search.trim().toLowerCase())) continue
        result.push({item,site,p,batch,key:status(item)})
      }
    }
    return result
  }
  function tally(items) {
    const counts = {yes:0,no:0,confirmed:0,candidate:0,missed:0,falseNegative:0,falsePositive:0,extra:0,
      initial:0,unknown:0,disputed:0}
    for (const {item,key} of items) {
      if (item.truth==='yes' || item.truth==='no') counts[item.truth]++
      if (Object.hasOwn(counts,key)) counts[key]++
    }
    return counts
  }
  function refresh() {
    const recordsByRun = series.runs.map(records)
    const items = recordsByRun[version], c = tally(items)
    const miss = c.missed+c.falseNegative
    const stat = (caption,value,sub,cls='')=>el('div','stat '+cls,
      el('span','',caption),el('strong','',String(value)),el('span','',sub))
    const blocks = el('div','stats',
      stat('确定正例',c.yes,c.no+' 个确定负例'),
      stat('确认命中',c.confirmed,'独立证据支持','good'),
      stat('仅候选命中',c.candidate,c.extra+' 个多余候选','open'),
      stat('未覆盖',miss,'其中 '+c.falseNegative+' 个错误完整排除',miss?'bad':''),
      stat('错误确认',c.falsePositive,'另有 '+(c.disputed+c.unknown+c.initial)+' 项单列',c.falsePositive?'bad':''))
    const legend = el('div','keys',['confirmed','candidate','absent'].map(k=>
      el('span','',el('i','swatch '+k),k==='absent'?'未覆盖':kinds[k])))
    const compare = el('div','panel comparison',el('div','head',el('h3','','同一指标的版本对照'),legend))
    for (const [i,round] of series.runs.entries()) {
      const rows = recordsByRun[i], n = tally(rows)
      const bar = el('div','bar')
      for (const [name,value] of [['confirmed',n.confirmed],['candidate',n.candidate],['absent',n.missed+n.falseNegative]]) {
        const part = el('i',name)
        part.style.width = (n.yes ? 100*value/n.yes : 0)+'%'
        bar.append(part)
      }
      const count = !rows.length?'无同项数据':n.yes ? n.confirmed+' + '+n.candidate+' / '+n.yes :
        n.no+' 个负例'
      const errors = '错误确认 '+n.falsePositive+' · 多余候选 '+n.extra+' · 错误排除 '+n.falseNegative
      const label = el(i===version?'strong':'span','',round.name)
      const line = el('div','compare',label,bar,el('b','',count))
      line.title = errors
      compare.append(line)
    }
    compare.append(note('分段按确定正例计算。数字依次为确认命中、仅候选命中和正例总数。'+
      '未覆盖包含未知路径及错误完整排除。版本对照随项目、分组和搜索变化，状态筛选仅影响下方记录。'),
      note('单列项含 '+c.disputed+' 个标注分歧、'+c.unknown+' 个未知和 '+c.initial+' 个初始化。'+
        (version>=2?'标签已公开，当前成绩只用于回归。':version===1?'当前版本的预测已在揭晓独立标注前保存。':'基线未读取后续模型建议。')))
    if (metric.includes('WithConsumption')) compare.append(note('补充情景假设调用者继续消费返回值。新增路径一律计为候选，原始读写及末端位置指标保持独立。'))
    if (metric.includes('BySite')) compare.append(note('此补充指标逐个展开读写位置，同时要求资源、末端源码范围和直接或间接路径匹配。原始指标仍使用资源汇总的首条证明。'))
    if (tab==='unseen') compare.append(note('原基线无法读取含空格的路径。对照版只替换路径读取模块，保留全部 89 个入口。'))
    if (current.review) {
      const report = current.review
      compare.append(note('本批全部项目的双路分析共 '+report.contexts+' 项，双方一致 '+report.matching+
        ' 项，意见不一致 '+report.differing+' 项，一方弃权 '+report.oneUnknown+' 项，双方弃权 '+
        report.bothUnknown+' 项，请求失败 '+(report.statuses.failed ?? 0)+' 项。'+
        (report.live?'远程试运行':'冻结回答回放')+'，实际入图 '+(report.admitted ?? 0)+' 项。'))
    }
    summary.replaceChildren(blocks,compare)
    const priority = key=>bad.has(key) || warning.has(key)
    const visible = items.filter(({key})=>!filter || (filter==='priority'?priority(key):key===filter))
    const rank = key=>bad.has(key)?0:warning.has(key)?1:key==='candidate'?2:key==='confirmed'?3:4
    visible.sort((a,b)=>rank(a.key)-rank(b.key))
    const list = el('div','scroll')
    const count = el('span','note',visible.length+' / '+items.length+' 条')
    count.setAttribute('aria-live','polite')
    const choices = el('section','panel',el('div','head topline',el('h3','','逐项核对'),count),list)
    let details = detail(visible[0],current), previous
    for (const row of visible) {
      const {p,item,site,key} = row
      const title = site.name ? [site.owner,site.name].filter(Boolean).join('.') : site.callee ?? site.file
      const target = item.resource ?? item.target?.[3]
      const btn = el('button','record',el('span','',el('strong','',title+(target?' → '+target:'')),
        el('small','',p.repo+' · '+site.file+'#L'+site.line+' · '+(langs[p.lang] ?? p.lang))),badge(key))
      btn.dataset.status = key
      if (!previous) previous = btn
      btn.setAttribute('aria-pressed',String(btn===previous))
      btn.onclick = ()=>{
        previous.setAttribute('aria-pressed','false')
        previous = btn
        btn.setAttribute('aria-pressed','true')
        const next = detail(row,current)
        details.replaceWith(next)
        details = next
        if (matchMedia('(max-width:960px)').matches) next.scrollIntoView({block:'start'})
      }
      list.append(btn)
    }
    if (!visible.length) list.append(el('p','empty','当前筛选下没有记录。'))
    const gaps = series.projects.flatMap((p,i)=>p.group===group && (!project || project===p.repo)
      && (!groupFilter || groupFilter===p.lang || groupFilter===p.cohort)
      ? current.projects[i].flags.map(f=>({repo:p.repo,...f})):[])
    const errors = current.projects.flatMap((b,i)=>series.projects[i].group===group?b.errors:[])
    listing.replaceChildren(el('div','grid',choices,details),
      raw('该组的范围提示和排除项（按项目与分组筛选） · '+gaps.length,gaps),
      raw('该组的全部分析错误 · '+errors.length,errors))
  }
}
setup()
})()
