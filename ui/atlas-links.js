// Optional extension for explicitly compared custom graphs. No code discovery,
// network fetch or cross-graph match by symbol name, URL or revision.
(() => {
  const root=$('#root');
  const graphs=new Map(DATA.atlas.map(g=>[g.id,{
    g,refs:new Map([...g.nodes.flatMap(n=>n.refs),...g.context].map(r=>[r.id,r]))
  }]));
  const key=p=>p.graph+'/'+p.ref;
  const byRef=new Map();
  const edges=[];
  let active=null, openingTarget=false;
  for(const {from,to,why} of DATA.comparisons) {
    for(const [source,target] of [[from,to],[to,from]]) {
      const id=edges.length;
      const row={source,target,why,id};
      if(!byRef.has(key(source)))byRef.set(key(source),[]);
      byRef.get(key(source)).push(row);
      edges.push(row);
    }
  }
  const address=p=>'#atlas/'+p.graph+'/'+p.owner+'/'+p.ref;
  const graphOf=hash=>hash.split('/')[1]||DATA.atlas[0].id;
  const entry=p=>graphs.get(p.graph);
  function inBranch(edge,hash) {
    const [scope,graph,node,trail]=hash.split('/');
    return scope==='#atlas' && graph===edge.target.graph && node===edge.target.owner &&
           trail?.split('~').includes(edge.target.ref);
  }
  function visit(hash) {
    // Only a visit made by this optional control can carry a return address.
    // A pasted hash, another feature or a different repository starts fresh.
    const saved=history.state?.atlasComparison;
    const edge=edges[saved?.id];
    if(edge && saved.visit===hash && inBranch(edge,hash) &&
       typeof saved.hash==='string' && saved.hash.startsWith('#atlas/'+edge.source.graph+'/') &&
       saved.hash.split('/')[3]?.split('~').at(-1)===edge.source.ref &&
       Number.isSafeInteger(saved.depth) && saved.depth>0)return saved;
    if(!active || active.visit===hash || !inBranch(edges[active.id],hash))return null;
    // The reader's local dependency, expand and compare operations use native
    // fragment navigation. Record only the consecutive entries of this branch.
    const child={...active,visit:hash,depth:active.depth+1};
    history.replaceState({...history.state,atlasComparison:child},'');
    return child;
  }
  function name(p,other){
    const {g}=entry(p);
    return g.repo && g.repo===entry(other).g.repo?g.title:g.name;
  }
  function opening(row,kind){
    const {target:t,source:s,why,id}=row;
    const {g,refs}=entry(t), r=refs.get(t.ref);
    const label=name(t,s);
    const title=(g.repo||g.name)+' · '+t.pin+'\n'+r.file+' · L'+r.line+'\n'+why;
    const head=`<span>${esc(label)}</span><code>${esc(short(t.pin))}</code>`;
    const body=kind==='compact'
      ?`${icon('link-2',14)}对照 ${head}${icon('arrow-up-right',13)}`
      :`<span class="ap-text"><b>${head}</b><span>${esc(why)}</span>
        <small>${esc(r.symbol)} · ${esc(filename(r.file))} · L${r.line}</small></span>${icon('arrow-up-right',15)}`;
    return `<a href="${address(t)}" class="ap-${kind}" data-ap="${id}" title="${esc(title)}">${body}</a>`;
  }
  function mount(){
    const graph=graphOf(location.hash);
    const piece=$('.at-new .at-snippet',root);
    const restore=active?.hash===location.hash?active:null;
    active=visit(location.hash);
    const entered=openingTarget;
    openingTarget=false;

    for(const button of $$('[data-ref]',root)) {
      if(byRef.has(graph+'/'+button.dataset.ref)) {
        $('small',button)?.insertAdjacentHTML('beforeend','<span class="ap-hint"> · 可跨图核对</span>');
      }
    }
    if(!piece)return;
    const rows=byRef.get(graph+'/'+piece.dataset.piece)||[];
    if(rows.length){
      const source=rows[0].source;
      const {g}=entry(source);
      const external=rows.some(r=>g.repo && entry(r.target).g.repo && g.repo!==entry(r.target).g.repo);
      const heading=external?'跨仓对照':'跨图对照';
      const prompt=rows.length===1?opening(rows[0],'compact'):
        `<button type="button" class="ap-compact" data-ap-list>${icon('link-2',14)}${heading} · ${rows.length} 处${icon('chevron-down',14)}</button>`;
      $('.at-new .at-why',root).insertAdjacentHTML('beforeend',prompt);
      piece.insertAdjacentHTML('afterend',`<section class="ap-links" aria-label="${heading}">
        <h3>${heading}<small>作者标注，未验证调用关系</small></h3>
        ${rows.map(row=>opening(row,'detail')).join('')}</section>`);
    }
    if(active){
      const {source,target,why}=edges[active.id];
      const ref=entry(source).refs.get(source.ref);
      $('.at-code-bar',root).insertAdjacentHTML('afterend',`<button type="button" data-ap-return class="ap-return" title="${esc(why)}">
        ${icon('corner-up-left',15)}<span>返回来源 · ${esc(name(source,target))} · ${esc(short(source.pin))} · ${esc(ref.symbol)} L${ref.line}</span>
      </button>`);
    }
    const pane=$('.at-aside-scroll',root);
    if(restore){
      const item=$$('[data-ap]',root).find(n=>Number(n.dataset.ap)===restore.id && n.className===restore.control);
      pane.scrollTop=restore.scroll;
      $('.at-path-scroll',root).scrollTop=restore.path;
      item?.focus({preventScroll:true});
      item?.scrollIntoView({block:'nearest'});
    }else if(active && entered) {
      pane.scrollTop=0;
      $('[data-ap-return]',root)?.focus({preventScroll:true});
    }
  }
  function back(){
    if(!active)return;
    if(history.state?.atlasComparison?.id===active.id && active.depth<history.length)history.go(-active.depth);
    else location.hash=active.hash;
  }
  root.addEventListener('click',event=>{
    if(event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button!==0)return;
    if(event.target.closest('[data-ap-return]'))return back();
    if(event.target.closest('[data-ap-list]')){
      const first=$('.ap-detail',root);
      first?.focus({preventScroll:true});
      $('.ap-links',root)?.scrollIntoView({block:'start'});
      return;
    }
    const anchor=event.target.closest('a[data-ap]');
    if(!anchor)return;
    event.preventDefault();
    const row=edges[Number(anchor.dataset.ap)];
    if(!row)return;
    const current=edges[active?.id];
    if(current && key(current.source)===key(row.target) && key(current.target)===key(row.source))return back();
    const frame={id:row.id,hash:location.hash,control:anchor.className,visit:address(row.target),depth:1,
      scroll:$('.at-aside-scroll',root).scrollTop,path:$('.at-path-scroll',root).scrollTop};
    history.pushState({atlasComparison:frame},'',frame.visit);
    openingTarget=true;
    Atlas.render();
  });
  // Atlas replaces root children after each route change, including moves
  // initiated from a modal. Observe only this boundary, never the added links.
  new MutationObserver(mount).observe(root,{childList:true});
})();
