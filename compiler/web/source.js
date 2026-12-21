// Compiled with map.js into the offline viewer. Nothing fetches source at runtime.
let currentView
const trail = []
function modal(content) {
  const dialog = $('dialog')
  dialog.innerHTML = content
  const title=dialog.querySelector('h2')
  dialog.setAttribute('aria-label',title?.innerText || '查找源码')
  dialog.scrollTop=0
  if (!dialog.open) dialog.showModal()
}
function navigate(cmd,a,b,c) {
  const more=$('dialog').open
  if (!more) trail.length=0
  if (cmd==='back') {
    if (!trail.length) return
    currentView=trail.pop()
  } else {
    if (more && currentView && cmd!=='jump') {
      if (trail.length===40) trail.shift()
      trail.push(currentView)
    }
    currentView={cmd:cmd==='jump'?'source':cmd,a,b,c}
  }
  const v=currentView
  if (v.cmd==='source') openFile(v.a,v.b,v.c)
  if (v.cmd==='edge') openEdge(v.a)
  if (v.cmd==='path') showPath(v.a,v.b)
  if (v.cmd==='search') search(v)
  if (v.cmd==='skipped') {
    modal(`<div class="top"><h2>条件编译跳过的区间</h2>${button('close','x','关闭')}</div>
      <div class="pad"><p>以下代码在当前配置中被跳过。Clang 按编译单元报告范围，Rust 按 cfg 条件报告范围。其他配置可能会启用同一段代码。</p><div class="sites"></div></div>`)
    siteList('跳过的源码',facts.skipped,24,s=>sourceBtn(s,s.file+' · L'+s.line+'–'+s.end,
      s.reason==='rust-cfg'?'Rust · cfg':'Clang 编译单元 · '+s.unit))
  }
}
const back=()=>trail.length ? button('back','arrow-left','返回上一步') : ''
function steps(sites,mode) {
  return `<ol class="steps ${mode}">${sites.map((site,i)=>{
    const label=sym(site.from)?.name || (site.container?(site.context==='callback'?'间接引用 ':'回调表 ')+site.container:'模块初始化')
    const dest=site.to ? (sym(site.to)?.name??site.to)+'()' : '写入 '+(sym(site.binding)?.name || site.binding)
    const reason=site.context?' 引用了 ':' → '
    const detail=site.library?' · '+site.library+(site.proof?' · '+why(site.proof):''):via(site)
    const note=mode==='normal' && sym(site.from)?.doc?.split('\n')[0].slice(0,72)
    return `<li><button data-act="source:${fileNum(site.file)}:${site.line}:${site.column}">
      <span class="step-no">${i+1}</span><span>${note?'<span class="step-note">'+esc(note)+'</span>':''}<strong>${esc(label+reason+dest)}</strong>
      <small>${esc(site.file)}:${site.line}:${site.column}${esc(detail)}</small></span>${icon('chevron-right',16)}</button>${proofLinks(site.proof)}</li>`
  }).join('')}</ol>`
}
// Attach the search box once per view. Only the small page of hits is redrawn
// while typing, so focus, keyboard selection and composition remain intact.
function siteList(title, rows, size, format, style=''){
  const view=currentView
  const box=$('dialog .sites')
  const hint='按文件、行号或符号筛选'
  box.innerHTML=`<div class="proof-head"><h3>${title} <em aria-live="polite"></em></h3>
    <div class="site-tools">${rows.length>size?`<label>${icon('search',15)}
    <input type="search" aria-label="${hint}" placeholder="${hint}" maxlength="256" autocomplete="off"></label>`:''}
    <span class="pages"></span></div></div><div class="site-rows ${style}"></div>`
  const output=box.querySelector('.site-rows')
  const search=box.querySelector('input')
  const paint=()=>{
    const query=view.filter?.trim().toLowerCase()||''
    const filtered=query?rows.filter(a=>[a.file+':'+a.line+':'+a.column,
      sym(a.from)?.name ?? a.from, sym(a.to)?.name, a.method, a.entity, a.library, a.container, a.names?.join(' ')]
      .join(' ').toLowerCase().includes(query)):rows
    const page=view.page||0
    box.querySelector('em').textContent=(query?filtered.length+' / ':'')+rows.length
    box.querySelector('.pages').innerHTML=pager(page,Math.ceil(filtered.length/size),'sitePage')
    output.innerHTML=filtered.slice(page*size,(page+1)*size).map(format).join('')||
      '<p role="status">没有符合条件的调用点，请更换关键词。</p>'
  }
  if (search){
    search.value=view.filter||''
    search.oninput=()=>{view.filter=search.value;view.page=0;paint()}
    search.onkeydown=e=>{
      if(e.isComposing||!['ArrowDown','Enter'].includes(e.key))return
      e.preventDefault()
      const first=output.querySelector('button')
      if(e.key==='Enter')first?.click()
      else first?.focus()
    }
  }
  box.onclick=e=>{
    const el=e.target.closest('[data-act^="sitePage:"]')
    if(!el)return
    e.stopPropagation()
    const direction=el.getAttribute('aria-label')
    view.page=Number(el.dataset.act.split(':')[1])
    paint()
    const buttons=Array.from(box.querySelectorAll('.pages button:enabled'))
    const next=buttons.find(b=>b.getAttribute('aria-label')===direction)||buttons[0]
    next?.focus({preventScroll:true})
  }
  paint()
}
function showPath(entity,index) {
  const e=entities[entity], target=e.targets[index], path=e.paths[index]
  const sites=[...path.calls.map(i=>facts.calls[i]),facts.accesses[path.write]]
  const clients=facts.calls.filter(x=>x.to===target && fileOf(x.file)?.id!==e.owner)
  const entry=sym(target)
  modal(`<div class="top">${back()}<h2>${icon('route',20)} 写入路径 · ${esc(e.id)}</h2>${button('close','x','关闭')}</div>
    <div class="pad path-info">
    <h3>${title(e.owner)}负责写入</h3>
    <p>以下是从公开入口到写入点的一条最短路径。选择任一步可查看该行源码。</p>
    ${clients.length?'<div class="sites"></div>':''}
    <h3>公开入口</h3>${sourceBtn(entry,entry.name+'()',entry.doc||entry.file+':'+entry.line)}
    <h3>内部调用与写入 <em>${sites.length} 步</em></h3>${steps(sites,'normal')}</div>`)
  if(clients.length)siteList('外部调用',clients,8,c=>
    sourceBtn(c,(sym(c.from)?.name||'模块初始化')+' → '+entry.name+'()',c.file+':'+c.line+(c.library?' · '+c.library:via(c))),'routes')
}

// Keep only the last file's offsets. Large generated files do not create one
// DOM node per line or force the browser to split the entire source into strings.
let indexed, startOf
function linesFor(file) {
  if (file===indexed) return startOf
  const source=m.sources[file]
  const breaks=/\r\n?|\n/g
  let count=1
  while(breaks.exec(source)) count++
  const offsets=new Uint32Array(count)
  for (let n=1;n<count;n++) {
    breaks.exec(source)
    offsets[n]=breaks.lastIndex
  }
  indexed=file
  startOf=offsets
  return offsets
}
function codeLine(file,line,column) {
  const source=m.sources[file], offsets=linesFor(file)
  const start=offsets[line-1], end=offsets[line]??source.length
  const focus=Math.min(end,start+Math.max(0,(column||1)-1))
  let left=Math.max(start,Math.min(focus-300,end-1600))
  let right=Math.min(end,left+1600)
  if (left>start && /[\uDC00-\uDFFF]/.test(source[left])) left--
  if (right<end && /[\uDC00-\uDFFF]/.test(source[right])) right++
  const raw=source.slice(left,right).replace(/[\r\n]+$/,'')
  const safe=s=>esc(s.replace(/[\p{Bidi_Control}\x00-\x08\x0b-\x1f]/gu,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')))
  const p=focus-left
  const word=column>1 && raw.slice(p).match(/^[\p{L}\p{N}_$]+/u)?.[0]
  const html=word?safe(raw.slice(0,p))+'<mark>'+safe(word)+'</mark>'+safe(raw.slice(p+word.length)):safe(raw)
  return (left>start?'…':'')+html+(right<end?'…':'')
}
function openFile(index,target,column) {
  const file=files[index]
  if (!file) return
  const count=linesFor(file).length
  const line=Math.max(1,Math.min(target||1,count))
  const first=Math.max(1,Math.min(line-80,count-160))
  const last=Math.min(count,first+160)
  const visible=c=>c.file===file && c.line>=first && c.line<=last
  const calls=facts.calls.filter(c=>visible(c)&&sym(c.to))
  const refs=facts.accesses.filter(c=>visible(c)&&entities.some(e=>e.binding===c.binding))
  const links=[...calls,...refs].sort((a,b)=>Math.abs(a.line-line)-Math.abs(b.line-line)).slice(0,48)
    .sort((a,b)=>a.line-b.line || a.column-b.column)
  const jump=(n,text)=>`<button class="inline" data-act="jump:${index}:${n}">${text}</button>`
  let lines=''
  for(let i=first;i<=last;i++)lines+=`<div class="line ${i===line?'target':''}"><i>${i}</i><span>${codeLine(file,i,i===line?column:0)}</span></div>`
  modal(`<div class="top">${back()}<h2>${icon('file-code')}${esc(file)}:${line}</h2>${button('close','x','关闭')}</div>
    ${count>161?`<form class="window"><span>第 ${first}–${last} 行，共 ${count} 行</span>
      ${first>1?jump(Math.max(first-81,1),'上一段'):''}${last<count?jump(Math.min(last+81,count),'下一段'):''}
      <input type="number" aria-label="跳到行" min="1" max="${count}" required value="${line}">
      <button type="submit">跳到行</button></form>`:''}
    <div class="lines code">${lines}</div>
    <div class="pad"><h3>调用与受保护访问${count>161?' · 当前范围':''}</h3><div class="links">${links.map(c=>{
      if(c.to){
        const dst=sym(c.to)
        return `<button data-act="source:${fileNum(dst.file)}:${dst.line}:${dst.column}">L${c.line} → ${esc(dst.name)}()${esc(via(c))}</button>`+proofLinks(c.proof)
      }
      return `<button data-act="source:${index}:${c.line}:${c.column}">L${c.line} · ${esc(access(c,c.binding.split('#')[1]))}</button>`+proofLinks(c.proof)
    }).join('')||'无可跳转的项目内调用'}</div>
    ${calls.length+refs.length>links.length?'<small>仅列出离目标最近的 48 项。</small>':''}</div>`)
  if($('.window')) {
    for(const el of document.querySelectorAll('.window [data-act]')) el.type='button'
    $('.window').onsubmit=e=>{e.preventDefault();navigate('jump',index,$('.window input').valueAsNumber)}
  }
  const code=$('.code')
  const focus=code.querySelector('.target')
  const bounds=code.getBoundingClientRect()
  code.scrollTop=focus.getBoundingClientRect().top-bounds.top-(code.clientHeight-focus.offsetHeight)/2
  const mark=focus.querySelector('mark')
  if(mark)code.scrollLeft=Math.max(0,mark.getBoundingClientRect().left-bounds.left-code.clientWidth/3)
}
function search(view) {
  modal(`<div class="top">${icon('search')}<input aria-label="查找模块或符号" placeholder="模块、实体、符号或文件路径，可加 :行号" maxlength="2048" autofocus>${button('close','x','关闭')}</div><div class="pad results"></div>`)
  const input = $('dialog input')
  input.value=view.query||''
  input.oninput = () => {
    const q = (view.query=input.value).trim()
    const coordinate=q.match(/^(.+?):(\d+)(?::(\d+))?$/)
    const phrase=(coordinate?.[1]||q).toLowerCase()
    const match=s=>s.toLowerCase().includes(phrase)
    const results=[]
    const limit=60
    if (!coordinate) {
      for(const n of modules)if(match(n.id+' '+(n.title||''))){
        results.push(`<button class="file" data-act="module:${uid(n.id)}">${icon(glyph(n.id))}${title(n.id)} · ${esc(n.id)}</button>`)
        if(results.length>=limit)break
      }
      for(const e of entities)if(match(e.id) && results.length<limit)
        results.push(sourceBtn(sym(e.binding),'实体 · '+e.id))
    }
    if(phrase)for(const file of files)if(match(file)&&results.length<limit) {
      const line=coordinate?+coordinate[2]:1
      if(coordinate && (line<1||line>linesFor(file).length)) continue
      results.push(sourceBtn({file,line,column:Number(coordinate?.[3]||1)},file.split('/').at(-1)))
    }
    if(!coordinate)for(const s of facts.symbols){
      if(results.length>=limit)break
      if(match(s.id+' '+(s.doc||''))) results.push(sourceBtn(s,s.name))
    }
    $('.results').innerHTML=results.join('')+(results.length===limit?'<small>最多列出 60 项，请缩小搜索范围。</small>':'')||'未找到匹配项'
  }
  input.onkeydown=e=>{
    if(!['Enter','ArrowDown'].includes(e.key)||e.isComposing)return
    e.preventDefault()
    const first=$('.results button')
    if(e.key==='Enter') first?.click()
    else first?.focus()
  }
  input.oninput()
  input.focus()
}
draw()
