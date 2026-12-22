const rows = doc.cases
const failures = rows.filter(c=>!c.ok).length, over = rows.filter(c=>c.overBudget).length
const suites = Map.groupBy(rows,c=>c.suite)
const labels = {
  'clean-boundary':'静态分析边界','atomic-kernel':'原子操作内核','plugin-ecosystem':'开放插件',
  'static-precision':'静态识别精度',bindings:'符号和资源绑定','uncertainty-fidelity':'动态行为与语法错误',polyglot:'跨语言分析',
  'l2-incremental':'增量等价性','resolution-loop':'规则与裁决','l3-auto-derive':'自动派生与展示',
  'navigation-budget':'导航与上下文成本','watch-mcp-live':'持续更新','integrity':'负对照'
}
const brandBar = el('header','',el('div','brandbar',brand(),el('span','repo','验收报告'),el('span','spring'),
  el('span','mono subtle fingerprint',doc.inputs.slice(0,12)),tag('Eval v'+doc.schema)))
const stat = (value,label,cls='')=>el('div','stat '+cls,el('span','',label),el('strong','',value))
const summary = el('div','summary',
  stat((rows.length-failures)+' / '+rows.length,'用例通过',failures?'bad':'good'),
  stat(over,'超出参考预算',over?'cost':''),stat(suites.size,'测试套件'),
  stat(doc.capabilities.commands.length,'CLI 与 MCP 命令'),stat(doc.capabilities.plugins.length,'内置插件'))
const phase = select('阶段',[['all','全部阶段'],...Array.from({length:doc.phase+1},(_,i)=>[''+i,'阶段 '+i])],'all',draw)
const status = select('状态',[['all','全部状态'],['fail','失败'],['over','超出预算'],['pass','通过']],'all',draw)
const search = el('input','select filter-input')
search.placeholder='搜索套件或用例'
search.setAttribute('aria-label',search.placeholder)
search.oninput=draw
const list = el('div','suite-list')
const count = el('span','subtle')
const detail = el('aside','case-detail')
const headingRow = el('div','wrap',el('h1','','静态分析验收'),tag('阶段 0–'+doc.phase),el('span','spring'),
  el('small','','本地实测 · 待人工复核'))
const main = el('main','evaluation',headingRow,summary,el('div','wrap',search,phase,status,count),
  el('div','eval-grid',list,detail),el('div','footnote mono','SHA-256  '+doc.inputs))
app.replaceChildren(brandBar,main)
let active = rows.find(c=>!c.ok) ?? rows.find(c=>c.overBudget) ?? rows[0]
const badge = c=>!c.ok?tag('失败','violation'):c.overBudget?tag('超出预算','warn'):tag('通过','static')
function inspect(row) {
  active = row
  for (const b of list.querySelectorAll('[data-id]')) b.setAttribute('aria-pressed',String(b.dataset.id===row.id))
  const items = [el('div','wrap',tag('阶段 '+row.phase),badge(row)),el('h2','',row.id.split('/').at(-1)),
    el('div','subtle',labels[row.suite]??row.suite,' · ',row.suite)]
  if (row.overBudget) items.push(el('p','notice','功能断言已通过。预算是观察值，单独记录，便于跟踪变化。'))
  for (const [label,value] of [['失败原因',row.message],['错误码',row.code],['测量值',row.metrics],['用例预期',row.expected],['实测结果',row.actual]]) {
    if (value!==undefined) items.push(el('h3','',label),el('pre','metric',typeof value==='string'?value:JSON.stringify(value,null,2)))
  }
  if (!row.metrics && !row.expected && !row.actual && row.ok)
    items.push(el('p','notice','用例中的全部断言已通过，没有单独记录测量值。'))
  items.push(el('h3','','复现命令'),el('pre','metric','npm run eval -- --phase '+row.phase))
  detail.replaceChildren(...items)
}
function draw() {
  const q = search.value.trim().toLowerCase()
  const filtered = rows.filter(c=>(phase.value==='all'||String(c.phase)===phase.value) &&
    (status.value==='all'||(status.value==='over'?c.overBudget:status.value==='pass'?c.ok:!c.ok)) &&
    (c.id+' '+labels[c.suite]).toLowerCase().includes(q))
  count.textContent = filtered.length+' 个用例'
  const content = []
  for (const [name,group] of Map.groupBy(filtered,c=>c.suite)) {
    content.push(el('div','suite-title',el('strong','',labels[name]??name),el('span','subtle','阶段 '+group[0].phase),
      el('span','spring'),el('small','',group.filter(c=>c.ok).length+' / '+group.length)))
    for (const c of group) {
      const b = button(c.id,'case',()=>{
        inspect(c)
        if (matchMedia('(max-width:780px)').matches) detail.scrollIntoView({block:'start'})
      },icon(!c.ok?'circle-alert':c.overBudget?'activity':'circle-check'),el('span','mono',c.id.split('/').at(-1)),
        el('span','spring'),badge(c),icon('chevron-right'))
      content.push(mark(b,'id',c.id))
    }
  }
  list.replaceChildren(...content)
  if (!filtered.length) {
    list.append(blank('当前条件下没有用例'))
    detail.replaceChildren()
  } else inspect(filtered.includes(active)?active:filtered[0])
}
draw()
