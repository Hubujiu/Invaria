const graphFilters = [['all','全部'],['static','静态'],['reviewed','裁决'],['uncertain','待确认'],['violation','违规']]
const edgeMode = e => e.diagnostic ? 'violation' : e.kind==='uncertainty' ? 'uncertain' :
  e.provenance==='static' ? 'static':'reviewed'
const role = m => m.owned.length ? ['shield-check','owner','所有者'] :
  m.stored.length ? ['database','storage','存储'] : m.dependencies.length ? ['blocks','module','模块'] :
  ['layers','leaf','模块']
function roleIcon(m) {
  const [name,cls] = role(m)
  return el('span','role-icon '+cls,icon(name,18))
}
function layout() {
  const vertical = innerWidth<650
  const W=182,H=94,gap=80,row=186
  const remaining = new Set(modules.keys()), columns = [], incoming = new Map()
  for (const id of remaining) incoming.set(id,new Set())
  for (const {from,to} of p.topology.dependencies) incoming.get(to)?.add(from)
  // Peel one dependency level at a time. For a cycle, start at the
  // remaining module with the fewest incoming dependencies.
  let level = [...remaining].filter(id=>!incoming.get(id).size)
  while (remaining.size) {
    if (!level.length) {
      let first
      for (const id of remaining)
        if (!first || incoming.get(id).size<incoming.get(first).size) first=id
      level.push(first)
    }
    columns.push(level)
    const next = []
    for (const id of level) {
      remaining.delete(id)
      for (const dep of modules.get(id).dependencies) {
        const pending = incoming.get(dep)
        if (pending?.delete(id) && !pending.size && remaining.has(dep)) next.push(dep)
      }
    }
    level = next
  }
  const breadth = Math.max(1,...columns.map(col=>col.length))
  const height = vertical ? columns.length*(H+68)+16 : breadth*row+92
  const width = vertical ? breadth*(W+36)+54 : columns.length*(W+gap)-gap+96
  const positions = new Map()
  columns.forEach((column,i)=>{
    column.forEach((id,j)=>{
      const rank = j-(column.length-1)/2
      positions.set(id,vertical ? {x:(width-W)/2+rank*(W+36),y:46+i*(H+68)} :
        {x:48+i*(W+gap),y:(height-H)/2+rank*row})
    })
  })
  return {positions,width,height,W,H,vertical}
}
function bundles() {
  const grouped = new Map()
  for (const e of p.topology.edges) {
    const mode = edgeMode(e)
    if (edgeFilter!=='all' && mode!==edgeFilter) continue
    const key = [e.source,e.dest,mode,e.provenance,e.status].join('|')
    if (!grouped.has(key)) grouped.set(key,{mode,key,source:e.source,dest:e.dest,edges:[]})
    grouped.get(key).edges.push(e)
  }
  return [...grouped.values()]
}
function drawEdge(group,graph,canvas,nodes,index,total) {
  const {W,H,positions} = graph
  const a = positions.get(group.source), b = positions.get(group.dest)
  if (!a) return
  const e = group.edges[0]
  const active = selected.group===group.key || selected.module===group.source || selected.module===group.dest
  const mode = group.mode, uncertain = mode==='uncertain'
  const lane = index-(total-1)/2
  const offset = lane*(graph.vertical?36:27)
  const port = lane*Math.min(27,(H-20)/Math.max(1,total-1))
  let path,midX,midY
  if (!b) {
    const x=a.x+W*.73
    midX=x+16;midY=a.y-26+offset
    path='M'+x+' '+a.y+' Q'+[x,midY,midX,midY].join(' ')
  } else if (a===b) {
    const x=a.x+W/2, y=a.y
    midX=x; midY=y-34+offset
    path='M'+(x-30)+' '+y+' C'+[x-30,midY-10,x+30,midY-10,x+30,y].join(' ')
  } else if (graph.vertical && b.y>a.y && b.y-a.y<H+100) {
    const x1=a.x+W/2+offset,x2=b.x+W/2+offset,y1=a.y+H,y2=b.y
    midX=(x1+x2)/2;midY=(y1+y2)/2
    path='M'+x1+' '+y1+' C'+[x1,midY,x2,midY,x2,y2-3].join(' ')
  } else if (graph.vertical) {
    const left=a.x<=b.x,sign=left?-1:1,x1=a.x+(left?0:W),x2=b.x+(left?0:W)
    const y1=a.y+H/2+port,y2=b.y+H/2+port
    midX=(left?20:graph.width-20)+offset;midY=(y1+y2)/2
    path='M'+x1+' '+y1+' C'+[midX,y1,midX,y1,midX,midY].join(' ')+' S'+[midX,y2,x2+3*sign,y2].join(' ')
  } else if (b.x>a.x && b.x-a.x<W+110) {
    const x1=a.x+W,x2=b.x,y1=a.y+H/2+port,y2=b.y+H/2+port
    // Keep ports on the card and fan out only the middle of each curve.
    const bend = (offset-port)*4/3
    midX=(x1+x2)/2;midY=(y1+y2)/2+offset-port
    path='M'+x1+' '+y1+' C'+[midX,y1+bend,midX,y2+bend,x2-3,y2].join(' ')
  } else {
    const up=a.y<=b.y && a.x<b.x
    const sign=up?-1:1,x1=a.x+W/2+offset,x2=b.x+W/2+offset
    const y1=a.y+(up?0:H),y2=b.y+(up?0:H)
    midY=(up?Math.min(y1,y2):Math.max(y1,y2))+sign*(68+offset)
    midX=(x1+x2)/2
    path='M'+x1+' '+y1+' C'+[x1,midY, x1,midY, midX,midY].join(' ')+' S'+[x2,midY,x2,y2+3*sign].join(' ')
  }
  const edge = svg('g',{class:'edge '+mode+(active?' active':''),'data-state':mode,'data-count':group.edges.length})
  const key = mode+((mode==='static' && active)?'-on':'')
  edge.append(svg('path',{class:'line',d:path,'marker-end':b?'url(#arrow-'+key+')':'none'}),svg('path',{class:'hit',d:path}))
  const pick = () => { selected = {group:group.key};renderGraphDetail(group) }
  edge.addEventListener('click',pick)
  canvas.append(mark(edge,'group',group.key))
  const badge = uncertain ? (e.status==='stale'?'过期':'?') : mode==='violation' ? '!' : mode==='reviewed' ? provenance[e.provenance] :
    group.edges.some(a=>a.kind==='write') ? '写' : group.edges.every(a=>a.kind==='read') ? '读' : group.edges.length
  const title = group.source+' → '+(group.dest ?? '未知目标')+' · '+group.edges.length+' 个位置'
  const label = button(title,'edge-badge '+mode+(active?' active':''),pick,badge)
  label.style.left=midX+'px'
  label.style.top=midY+'px'
  nodes.append(mark(mark(label,'edge',mode),'group',group.key))
}
function renderGraphDetail(group) {
  const aside = document.querySelector('#inspector')
  aside.replaceChildren(group?edgeDetail(group):moduleDetail(modules.get(selected.module)))
  aside.scrollTop=0
  for (const node of document.querySelectorAll('[data-node]')) node.classList.toggle('selected',selected.module===node.dataset.node)
  const active = new Set(bundles().filter(g=>selected.group===g.key ||
    selected.module && (g.source===selected.module || g.dest===selected.module)).map(g=>g.key))
  for (const node of document.querySelectorAll('[data-group]')) {
    const on = active.has(node.dataset.group)
    node.classList.toggle('active',on)
    if (node.dataset.state==='static') node.firstChild.setAttribute('marker-end','url(#arrow-static'+(on?'-on':'')+')')
    if (node.dataset.edge) node.setAttribute('aria-pressed',String(node.dataset.group===selected.group))
  }
  if (innerWidth<850) aside.scrollIntoView({block:'start',behavior:'smooth'})
}
function graphPanel() {
  const graph = layout()
  const filters = el('div','filters',graphFilters.map(([id,label])=>{
    const count = p.topology.edges.filter(e=>edgeMode(e)===id).length
    const b = button(label,'filter '+id+(edgeFilter===id?' on':''),()=>{
      edgeFilter=id
      if (selected.group) selected = {module:p.topology.modules[0]?.id}
      render()
    },id==='all'?null:el('i','sample'),label,id==='all'?null:el('span','small-number',count))
    b.setAttribute('aria-pressed',edgeFilter===id)
    return mark(b,'filter',id)
  }))
  const head = el('div','graph-head',heading('模块依赖',modules.size+' 个模块  ·  '+p.capabilities.length+' 个入口  ·  '+p.entities.length+' 个受保护实体'),filters)
  if (!modules.size) return el('main','plain',head,blank('当前快照没有模块'))
  const scene = el('div','scene')
  scene.style.width=graph.width+'px';scene.style.height=graph.height+'px'
  const canvas = svg('svg',{class:'canvas',width:graph.width,height:graph.height})
  const defs = svg('defs',{})
  for (const name of ['static','static-on','reviewed','uncertain','violation']) {
    const marker = svg('marker',{id:'arrow-'+name,markerWidth:8,markerHeight:8,refX:6.8,refY:3.5,
      orient:'auto',markerUnits:'userSpaceOnUse'})
    marker.append(svg('path',{d:'M0 0 L7 3.5 L0 7Z',class:'arrow '+name}))
    defs.append(marker)
  }
  canvas.append(defs)
  scene.append(canvas)
  const groups = bundles()
  const byPair = new Map()
  for (const group of groups) {
    const pair=[group.source,group.dest].join('|')
    if (!byPair.has(pair)) byPair.set(pair,[])
    byPair.get(pair).push(group)
  }
  for (const pair of byPair.values()) pair.forEach((g,i)=>drawEdge(g,graph,canvas,scene,i,pair.length))
  const participating = new Set(groups.flatMap(g=>[g.source,g.dest]))
  for (const [id,m] of modules) {
    const {x,y} = graph.positions.get(id)
    const [,cls,label] = role(m)
    const node = button(id+' · '+m.summary,'node '+cls+(selected.module===id?' selected':'')+
      (edgeFilter!=='all'&&!participating.has(id)?' muted':''),()=>{
        selected={module:id}
        renderGraphDetail()
      },el('div','node-title',roleIcon(m),el('strong','clip',id)),
      el('div','node-meta',m.files.length+' 文件',el('i','dot'),m.entries.length+' 入口',el('span','spring'),
        m.pending ? tag('? '+m.pending,'amber') : m.owned.length || m.stored.length ? tag(label,cls) : null))
    node.style.left=x+'px';node.style.top=y+'px'
    node.style.width=graph.W+'px';node.style.height=graph.H+'px'
    scene.append(mark(node,'node',id))
  }
  const field = el('div','field',scene)
  const view = el('div','viewport',field)
  const value = el('output','')
  function size() {
    const width = view.clientWidth, height = view.clientHeight
    if (graph.vertical!==(innerWidth<650)) { render(); return }
    if (!manualZoom) zoom = Math.max(graph.vertical ? .67 : .54,Math.min(1.16,width/graph.width,height/graph.height))
    value.textContent=Math.round(zoom*100)+'%'
    field.style.width = Math.max(graph.width*zoom,width)+'px'
    field.style.height = Math.max(graph.height*zoom,height)+'px'
    scene.style.transform='translate(-50%,-50%) scale('+zoom+')'
  }
  function scale(step) {
    manualZoom = !!step
    zoom=Math.min(2,Math.max(.38,zoom+step))
    size()
  }
  let drag
  view.onpointerdown = e=>{
    if (e.target.closest('button,.edge') || e.pointerType!=='mouse') return
    drag = [e.clientX+view.scrollLeft,e.clientY+view.scrollTop]
    view.setPointerCapture(e.pointerId)
  }
  view.onpointermove = e=>{ if (drag) view.scrollTo(drag[0]-e.clientX,drag[1]-e.clientY) }
  view.onlostpointercapture = () => {drag=null}
  const observer = new ResizeObserver(size)
  observer.observe(view)
  disconnect=()=>observer.disconnect()
  const toolbar = el('div','zoom',button('缩小','icon-btn',()=>scale(-.12),icon('minus')),value,
    button('放大','icon-btn',()=>scale(.12),icon('plus')),el('span','divider'),
    button('适应窗口','icon-btn',()=>scale(0),icon('expand')))
  const note = el('div','graph-bottom',toolbar,el('div','hint',icon('circle-help',15),'点击模块或连线查看证据'))
  const match = groups.find(g=>g.key===selected.group)
  const detail = match?edgeDetail(match):moduleDetail(modules.get(selected.module) ?? p.topology.modules[0])
  const inspector = el('aside','inspector',detail)
  inspector.id='inspector'
  return el('main','workspace',el('section','graph',head,view,note),inspector)
}
