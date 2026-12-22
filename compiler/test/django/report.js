const rounds = [
  ['history','留出 · 版本与历史记录 · 完整接收链和框架源码'],
  ['history-models','同组复测 · 版本与历史记录 · 补入模型定义'],
  ['final','首次留出 · 权限与审计 · 末次调用'],
  ['chain','同组复测 · 权限与审计 · 完整接收链'],
  ['framework','同组复测 · 权限与审计 · 再加框架源码'],
  ['accounts','开发样本 · 账号与定时任务'],
  ['files','开发样本 · 文件与标签'],
  ['accounts-bound','方法消歧后 · 账号与定时任务'],
  ['final-bound','方法消歧后 · 权限与审计 · 末次调用'],
  ['chain-bound','方法消歧后 · 权限与审计 · 完整接收链'],
  ['chain-prompt','调整指令后 · 权限与审计 · 完整接收链'],
  ['framework-bound','方法消歧后 · 权限与审计 · 含框架源码']
]
const effects = {query:'构造查询',read:'读取',lock:'行锁选项',write:'写入','conditional-write':'条件写入',
  'no-write':'无写入',unknown:'未决'}
const statuses = {partial:'部分候选',proposed:'待审提案','no-write':'无写入意见',abstained:'弃权',disputed:'分歧'}
const positive = r=>['write','conditional-write'].includes(r.effect)
const text = (a,b)=>a+' / '+b
const stat = (label,value,cls='')=>el('div','stat '+cls,label,el('strong','',value))
const header = el('header','',el('div','brandbar',brand(),el('span','repo','跨项目复核'),el('span','spring'),
  tag('冻结回放 · 未审批','warn')))
const round = select('实验轮次',rounds,'history',change)
round.classList.add('round')
const projects = select('项目',[],'',draw)
const filter = select('状态',[['all','全部状态'],['uncovered','未覆盖的写入'],['unknown','全部未决'],
  ['error','明确误报或漏判'],['extra','多报的目标'],['omitted','已识别写入但漏报目标'],['partial','部分写入候选'],['write','参考为写入'],
  ['votes','有两路意见'],['absent','有未匹配调用']],'all',draw)
const search = el('input','select filter-input')
search.placeholder = '搜索路径、方法或资源'
search.setAttribute('aria-label',search.placeholder)
search.oninput = draw
const summary = el('div','summary'), info = el('p','subtitle'), count = el('small')
const list = el('div','suite-list'), detail = el('aside','case-detail'), foot = el('div','footnote mono')
const main = el('main','evaluation',
  el('div','wrap',el('h1','','Django 写入复核'),el('span','spring'),round),info,summary,
  el('div','wrap',search,projects,filter,count),el('div','eval-grid',list,detail),foot)
app.replaceChildren(header,main)
let rows, active

function change() {
  const {prefix,runs,baseline,predictions,votes,predictionsDigest} = doc.reports[round.value]
  const previous = projects.value
  projects.replaceChildren(new Option('全部项目','all'),...runs.map(r=>new Option(r.name,r.name,false,r.name===previous)))
  info.textContent = ({
    history:'28 个位置含 registry_tests 的 8 处测试写入。两次独立源码标注都保留了未确定的运行时模型。',
    'history-models':'仍为 28 个位置。补入两份测试模型定义，多识别 6 处直接写入，均未覆盖信号触发的历史模型。',
    final:'首次按末次调用预测，对照整条表达式。切换至同组复测可追踪同一位置。',
    chain:'仍为首次留出的 87 个位置。加入接收链前序操作，未补入框架源码。',
    'chain-prompt':'只调整了两路分析指令。原来的 1 处明确漏判转为未决，写入命中仍为 4/33，未补入框架源码。',
    framework:'仍为首次留出的 87 个位置。额外提供 Django 5.2.20 中权限和内容类型的模型源码。'
  })[round.value] ?? (round.value.endsWith('-bound') ?
    '复测保留原位置，只为方法消歧后发生变化的输入重新取得两份意见。目标按数据库模型计。' :
    '本组用于开发与复测。按末次调用预测，对照整条表达式，目标按数据库模型计。')
  foot.textContent = '预测摘要 SHA-256  '+predictionsDigest
  rows = baseline.map((op,i)=>{
    const id = op.id, ref = doc.references[prefix][id], pred = predictions[i]
    const run = runs.find(r=>ref.file.startsWith(r.directory+'/'))
    const steps = [...(op.prefixes ?? []),op].map(s=>({...s,vote:votes[s.issueId]}))
    const unknown = pred.effect==='unknown', write = positive(ref), hit = positive(pred)
    const error = !unknown && hit!==write, uncovered = unknown && write
    const targets = pred.writeTargets ?? [], extra = ref.targetsComplete && targets.some(t=>!ref.writeTargets.includes(t))
    const partial = hit && pred.targetsComplete===false
    const omitted = hit && !partial && ref.writeTargets.some(t=>!targets.includes(t))
    const badge = error ? [write?'明确漏判':'明确误报','violation'] : extra ? ['多报目标','violation'] :
      omitted ? ['漏报目标','violation'] :
      unknown ? [write?'写入未覆盖':'未决','warn'] : partial ? ['部分候选','partial'] : [hit?'写入命中':'无写入命中','static']
    return {id,ref,pred,run,steps,badge,all:true,unknown,uncovered,error,write,extra,omitted,partial,
      absent:steps.some(s=>s.missing),votes:steps.some(s=>s.vote),hit,
      query:[id,...targets,...ref.writeTargets,...steps.map(s=>s.id)].join(' ').toLowerCase()}
  })
  draw()
}

function evidence(label,description,items) {
  return [el('h3','',label),el('p','',description),
    el('details','',el('summary','','查看 '+items.length+' 条依据'),el('pre','metric',items.join('\n')))]
}
function targets(label,items,complete) {
  return el('pre','metric',label+(complete===false?' · 目标集开放':'')+'\n'+(items.join('\n')||'尚未确定'))
}
function inspect(row) {
  active = row.id
  for (const b of list.querySelectorAll('[data-id]')) b.setAttribute('aria-pressed',String(b.dataset.id===active))
  const {ref,pred,run,steps,badge} = row
  const items = [el('div','wrap',tag(...badge),tag('参考 · '+effects[ref.effect]),tag('预测 · '+effects[pred.effect])),
    el('h2','',ref.method),el('div','mono subtle',row.id.split('#')[0]),
    el('div','mono subtle',run.name+' @ '+run.revision.slice(0,12))]
  if (positive(ref)) items.push(targets('参考资源',ref.writeTargets,ref.targetsComplete))
  if (positive(pred)) items.push(targets('预测资源',pred.writeTargets,pred.targetsComplete))
  if (row.omitted) items.push(targets('已知但未报告的模型',ref.writeTargets.filter(t=>!pred.writeTargets.includes(t))))
  for (const step of steps) {
    const v = step.vote
    const state = v ? statuses[v.status] : step.missing ? '未匹配到 L2 操作' : 'L2 · '+effects[step.effect]
    const body = el('section','',el('div','wrap',el('b','mono',step.id.split('#')[1]),tag(state,v||step.missing?'warn':'static')))
    if (v) for (const [name,answer] of [['提议者',v.proposal],['复核者',v.review]]) {
      body.append(...evidence(name+' · '+effects[answer.effect],answer.rationale,answer.evidence))
      if (answer.targets.length) body.append(targets('意见中的资源',answer.targets,answer.complete))
    }
    if (v) body.append(el('div','footnote mono',v.id))
    items.push(body)
  }
  items.push(...evidence('独立源码标注',ref.reason,ref.evidence))
  const other = doc.second[row.id]
  if (other) {
    items.push(...evidence('第二次独立标注 · '+effects[other.effect],other.reason,other.evidence))
    if (positive(other)) items.push(targets('第二次标注的资源 · 不参与计分',other.writeTargets,other.targetsComplete))
  }
  detail.replaceChildren(...items)
  detail.scrollTop = 0
}

function draw() {
  const batch = rows.filter(r=>projects.value==='all'||projects.value===r.run.name)
  const num = predicate=>batch.filter(predicate).length
  summary.replaceChildren(stat('写入命中',text(num(r=>r.write && r.hit),num(r=>r.write)),'good'),
    stat('无写入命中',text(num(r=>!r.write && !r.unknown && !r.hit),num(r=>!r.write))),
    stat('明确误报 / 漏判',text(num(r=>r.error && !r.write),num(r=>r.error && r.write)),num(r=>r.error)?'bad':''),
    stat('未决 / 其中写入',text(num(r=>r.unknown),num(r=>r.uncovered)),'cost'),
    stat('多报目标的位置',num(r=>r.extra),num(r=>r.extra)?'bad':''),
    stat('命中写入但漏报目标',num(r=>r.omitted),num(r=>r.omitted)?'bad':''))
  const q = search.value.trim().toLowerCase()
  const selected = batch.filter(r=>r[filter.value] && r.query.includes(q))
  count.textContent = '显示 '+text(selected.length,batch.length)+' 个位置'
  const content = []
  for (const [run,group] of Map.groupBy(selected,r=>r.run)) {
    content.push(el('div','suite-title',el('b','',run.name),el('span','spring'),el('small','',group.length+' 个位置')))
    for (const r of group) {
      const b = button(r.id,'case',()=>{
        inspect(r)
        if (matchMedia('(max-width:780px)').matches) detail.scrollIntoView({block:'start'})
      },el('span','where mono',el('b','',r.ref.method),el('small','',r.id.split('#')[0])),tag(...r.badge),icon('chevron-right'))
      content.push(mark(b,'id',r.id))
    }
  }
  list.replaceChildren(...content)
  if (!selected.length) {
    list.append(blank('没有符合条件的位置'))
    detail.replaceChildren()
  } else inspect(selected.find(r=>r.id===active) ?? selected.find(r=>r.error||r.extra||r.omitted) ?? selected[0])
}
change()
