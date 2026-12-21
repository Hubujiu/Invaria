// This is a viewport over the original directed edges. Evidence, symbol IDs
// and diagnostics keep their indices when the user changes the focus or page.
const incoming=new Map(modules.map(n=>[n.id,[]]))
const outgoing=new Map(modules.map(n=>[n.id,[]]))
const attention=new Set(modules.filter(n=>n.files.some(f=>affectedFiles.has(f))).map(n=>n.id))
for(const [i,e] of edges.entries()){
  if(breach(e))attention.add(e.from)
  incoming.get(e.to).push(i)
  outgoing.get(e.from).push(i)
}
const prioritize=(a,b)=>Number(breach(edges[b]))-Number(breach(edges[a])) || a-b
const directoryIds=modules.map(n=>n.id).sort((a,b)=>Number(attention.has(b))-Number(attention.has(a)) ||
  Number(!!owner(b))-Number(!!owner(a)))
let localPage=0, lastCenter
function shortLabel(text,limit) {
  let size=0,label=''
  for(const c of text) {
    size+=/^[\x20-\x7e]$/.test(c)?1:2
    if(size>limit)return label+'…'
    label+=c
  }
  return label
}
function pager(page,count,act){
  if(count<=1)return ''
  const arrow=(d,iconName,label)=>`<button class="square" title="${label}" aria-label="${label}" data-act="${act}:${page+d}" ${page+d<0||page+d>=count?'disabled':''}>${icon(iconName,16)}</button>`
  return `<span class="pagination">${arrow(-1,'chevron-left','上一页')}<span aria-live="polite">${page+1} / ${count}</span>${arrow(1,'chevron-right','下一页')}</span>`
}
function directory(page){
  const limit=24
  modal(`<div class="top"><h2>${icon('layers')}全部模块 <em>${modules.length}</em></h2>
    ${pager(page,Math.ceil(modules.length/limit),'listPage')}${button('close','x','关闭')}</div>
    <div class="pad directory">${directoryIds.slice(page*limit,page*limit+limit).map(id=>{
      const n=mod(id), badge=attention.has(id)?'需处理':owner(id)?'写入所有者':''
      return `<button data-act="module:${uid(id)}"><span class="mini t${uid(id)%6}">${icon(glyph(id),18)}</span>
        <span><strong>${title(id)}</strong>${badge?`<small class="${attention.has(id)?'danger':''}">${badge}</small>`:''}
        <code>${esc(id)}</code><span>上游 ${incoming.get(id).length}　下游 ${outgoing.get(id).length}　${n.files.length} 文件</span></span></button>`
    }).join('')}</div>`)
}
function changeNeighbors(page){
  localPage=page
  const current=$('.canvas')
  const full=current.classList.contains('expanded')
  current.outerHTML=canvas()
  if(full)action($('[data-act=full]'))
  resize()
  $('.canvas .pagination button:not(:disabled)')?.focus({preventScroll:true})
}
function neighborhood(){
  const center=(isReview() && fileOf(allIssues[activeIssue]?.file)?.id) || selection
  const vertical=narrow.matches
  const limit=vertical?2:3
  const upstream=incoming.get(center), downstream=outgoing.get(center)
  const count=Math.ceil(Math.max(upstream.length,downstream.length)/limit)
  if(lastCenter!==center || localPage>=count)localPage=0
  lastCenter=center
  const width=vertical?390:880, height=vertical?550:460
  const cx=width/2,cy=height/2
  const bar=`<div class="local-bar"><button data-act="modules">${icon('list-tree',16)}全部 ${modules.length} 个模块</button>
    <span>上游 ${upstream.length}　下游 ${downstream.length}</span>${pager(localPage,count,'neighbors')}</div>`
  const node=(id,x,y)=>nodeGraphic(mod(id),uid(id),{x,y,width:168,height:100})
  const nodes=[node(center,cx,cy)],lines=[],visible=[]
  for(const [direction,group] of [[-1,upstream],[1,downstream]]){
    const page=group.length<=limit ? group : group.sort(prioritize).slice(localPage*limit,(localPage+1)*limit)
    for(const [row,index] of page.entries()){
      const offset=row-(page.length-1)/2
      const x=cx+(vertical?offset*188:direction*325)
      const y=cy+(vertical?direction*194:offset*148)
      const e=edges[index]
      visible.push(e)
      nodes.push(node(direction<0?e.from:e.to,x,y))
      const start=vertical?{x:cx+offset*72,y:cy+direction*50}:{x:cx+direction*84,y:cy+offset*28}
      const end=vertical?{x,y:y-direction*50}:{x:x-direction*84,y}
      const mid={x:(end.x+start.x)/2,y:(end.y+start.y)/2}
      const path=vertical?[start,{x:start.x,y:mid.y},mid,{x:end.x,y:mid.y},end]:
        [start,{x:mid.x,y:start.y},mid,{x:mid.x,y:end.y},end]
      lines.push(edgeGraphic(e,index,direction<0?path.reverse():path))
    }
  }
  return {size:{width,height},bar,visible,graphic:lines.join('')+nodes.join('')}
}
