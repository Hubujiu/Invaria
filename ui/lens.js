// All three projections read the same checked examples. Only stable public
// identifiers go in the fragment. No input values or database details travel.
const lcDefaultVersion='c';
const lcViews={a:['流程','workflow'],b:['实体','blocks'],c:['时序','activity']};
const lcTopics={stock:['库存扣减','package'],payment:['支付与收款','wallet'],account:['账号更新','user']};
const LC={topic:'stock',version:lcDefaultVersion,mode:'',run:'',index:0,timer:null};
const isLensPage=()=>isSaleor()&&S.saleorMode==='lens';
const lcPosition=()=>[LC.mode,LC.run,LC.index].join('~');
const lcHash=()=>['#saleor/lens',LC.topic,LC.version,lcPosition()].join('/');
function lcStop(){
  if(LC.timer)clearInterval(LC.timer);
  LC.timer=null;
}
function lcSet(topic,version,details=''){
  lcStop();
  const [modeName,runName,index]=details.split('~');
  const item=Object.hasOwn(DATA.lens.cases,topic)?topic:'stock';
  const target=DATA.lens.cases[item];
  const mode=target.modes.find(m=>m.id===modeName)||target.modes[0];
  const run=mode.runs.find(r=>r.id===runName)||mode.runs.find(r=>r.failed)||mode.runs[0];
  const firstAlert=run.steps.findIndex(s=>s.risk);
  const start=firstAlert===-1?run.steps.length-1:firstAlert;
  Object.assign(LC,{topic:item,version:Object.hasOwn(lcViews,version)?version:lcDefaultVersion,
    mode:mode.id,run:run.id,index:/^\d+$/.test(index)&&run.steps[+index]?+index:start});
}
function lcContext(){
  const {topic,version,index}=LC;
  const {cases,entities,evidence}=DATA.lens;
  const item=cases[topic];
  const mode=item.modes.find(m=>m.id===LC.mode);
  const run=mode.runs.find(r=>r.id===LC.run);
  return {topic,version,case:item,mode,run,index,step:run.steps[index],playing:!!LC.timer,cases,entities,evidence};
}
function lcModelRoute(){
  const {mode,run,index}=lcContext();
  // CAS exposes a separate conflict/recheck transition in the state graph.
  const at=index===run.steps.length-1?'':'/'+(index+1);
  return '#formal/'+mode.id+'/'+run.id+at;
}
function lcTopBar(){
  const tabs=(options,action,current,label)=>`<div class="lc-switch" role="group" aria-label="${label}">${
    Object.entries(options).map(([id,[name,i]])=>btn('lc-'+action+':'+id,icon(i,15)+'<span>'+name+'</span>',
      current===id?'lc-current':'','','aria-pressed="'+(current===id)+'"')).join('')}</div>`;
  return `<nav class="lc-topbar" aria-label="交互示例">${tabs(lcTopics,'topic',LC.topic,'示例')}
    ${LC.topic==='stock'&&DATA.formal?`<span class="lc-archive">
      <span>历史实测仅供对照</span>
      <a href="${lcModelRoute()}" title="在独立的 TLA+ 模型中查看这一交错。模型结论不引用历史实测。">${icon('git-fork',15)}并发状态图 · TLA+${icon('arrow-right',14)}</a></span>`:''}
    <span class="grow"></span>${tabs(lcViews,'version',LC.version,'视图')}
    ${ib('copy-route','link-2','复制当前步骤链接')}</nav>`;
}
function lcContent(){
  const ctx=lcContext();
  return ({a:renderLensA,b:renderLensB,c:renderLensC})[LC.version](ctx);
}
function lensPage(){
  return `<div class="page-scroll lc-page">${lcTopBar()}<div class="lc-stage">${lcContent()}</div>
    <div class="lc-notice" aria-live="polite" aria-atomic="true"></div></div>`;
}
function lcFocus(){
  const viewport=$('.lens-c .c-viewport'),node=$('.lens-c .c-now');
  if(viewport&&node){
    const off=node.getBoundingClientRect().left-viewport.getBoundingClientRect().left;
    if(off<0||off+node.offsetWidth>viewport.clientWidth)
      viewport.scrollLeft+=off+(node.offsetWidth-viewport.clientWidth)/2;
  }
}
function lcRefresh(replace=true){
  const stage=$('.lc-stage'),page=$('.lc-page');
  if(!stage||!page)return lcStop();
  const saved=page.scrollTop,control=inspectorFocus(stage);
  const expanded=$$('details',stage).map(e=>e.open);
  const viewport=$('.lens-c .c-viewport',stage)?.scrollLeft;
  stage.innerHTML=lcContent();
  const modelLink=$('.lc-archive a');
  if(modelLink)modelLink.href=lcModelRoute();
  if(replace)$$('details',stage).forEach((el,i)=>{if(i<expanded.length)el.open=expanded[i];});
  if(viewport&&$('.lens-c .c-viewport'))$('.lens-c .c-viewport').scrollLeft=viewport;
  page.scrollTop=saved;
  if(control&&!focusInspector(control,stage)){
    const selected=$('[data-act="lc-step:'+LC.index+'"]',stage);
    selected?.focus({preventScroll:true});
  }
  lcFocus();
  const {index,step,run}=lcContext();
  $('.lc-notice').textContent='第 '+(index+1)+' 步，共 '+run.steps.length+' 步。'+step.actor+' · '+step.label+'。'+step.state;
  syncUrl(replace?'replace':'push');
}
function lcAdvance(index,fromTimer=false){
  const last=lcContext().run.steps.length-1;
  if(!fromTimer||index>=last)lcStop();
  LC.index=Math.max(0,Math.min(last,index));
  lcRefresh();
}
function lcToggle(){
  if(LC.timer){lcStop();lcRefresh();return;}
  if(LC.index===lcContext().run.steps.length-1) LC.index=0;
  LC.timer=setInterval(()=>{
    if(!isLensPage()||S.dialog||document.hidden){lcStop();if(isLensPage())lcRefresh();return;}
    lcAdvance(LC.index+1,true);
  },1600);
  lcRefresh();
}
function lcPause(){
  if(!LC.timer)return;
  lcStop();
  if(isLensPage())lcRefresh();
}
async function lcGo(topic,version=lcDefaultVersion,selection=''){
  if(!S.saleor)await unpackIndex();
  goCatalog('lens',topic,version,selection);
}
function lcDispatch(action){
  const [a,x,y,z]=action.split(':');
  if(a==='lc-topic')return lcGo(x,isLensPage()?LC.version:lcDefaultVersion);
  if(a==='lc-expand')return expandInspector();
  if(a==='lc-close')return closeInspector(true);
  if(a==='lc-schedule'){
    if(isLensPage()&&LC.topic===x&&!S.dialog){
      lcSet(LC.topic,LC.version,y);
      return lcRefresh(false);
    }
    return lcGo(x,isLensPage()?LC.version:lcDefaultVersion,y||'');
  }
  if(a==='lc-orm')return inspectORM(x,y,z);
  if(a==='lc-virtual')return inspectVirtual(x,y);
  if(a==='lc-ref')return inspectExample(x,y);
  if(a==='lc-code')return inspectCode(x);
  if(a==='lc-proof'&&['Stale','Atomic'].includes(x))return openDialog('lcProof',x);
  if(a==='lc-copy')return copyText(DATA.lens.evidence[x].source);
  if(a==='lc-stock-trace')return openStockTrace(x,y);
  if(a==='lc-jump'&&['flow','record'].includes(x)){
    const panel=$('[data-lc-panel="'+x+'"]');
    panel?.scrollIntoView({block:'start'});panel?.focus({preventScroll:true});
    return;
  }
  if(!isLensPage())return;
  const {mode,run}=lcContext();
  switch(a){
    case 'lc-version':return lcGo(LC.topic,x,lcPosition());
    case 'lc-mode':
      lcSet(LC.topic,LC.version,[x,run.id,LC.topic==='stock'?LC.index:''].join('~'));
      return lcRefresh(false);
    case 'lc-run':
      lcSet(LC.topic,LC.version,[mode.id,x].join('~'));
      return lcRefresh(false);
    case 'lc-step':if(run.steps[+x])lcAdvance(+x);return;
    case 'lc-prev':return lcAdvance(LC.index-1);
    case 'lc-next':return lcAdvance(LC.index+1);
    case 'lc-play':return lcToggle();
    case 'lc-flow':{
      const matches=run.steps.map((s,i)=>s.node===x?i:-1).filter(i=>i>=0);
      if(matches.length)return lcAdvance(matches.find(i=>i>LC.index)??matches[0]);
      const f=mode.flows.find(item=>item.id===x);
      if(f)return inspectExample(f.entity,f.field);
      return;
    }
  }
}
function lcSearch(){
  const rows=Object.entries(lcTopics).map(([key,[name,i]])=>['lc-topic:'+key,i,name,'交互示例 · '+DATA.lens.cases[key].summary]);
  if(DATA.formal)rows.unshift(['formal','git-fork','并发分析 · TLA+ 状态图','五种策略 · 状态枚举与源码映射']);
  for(const [key,model] of Object.entries(DATA.lens.entities)){
    const intro='示例 · '+(model.kind==='virtual'?'虚拟实体 · ':'')+model.name;
    rows.push(['lc-ref:'+key,'blocks',model.name,intro+' · '+model.symbol]);
    for(const field of [...model.fields,...model.actions])
      rows.push(['lc-ref:'+key+':'+field.id,'braces',model.symbol+'.'+field.symbol,intro+' · '+field.name]);
  }
  rows.push(['lc-stock-trace:race','activity','Saleor · 库存并发时序','提交订单 · 预检通过后缺货 · Stock']);
  if(S.saleor)for(const g of Object.values(DATA.lens.virtual)){
    const label='Saleor · 虚拟实体 · '+g.name+'()';
    rows.push(['lc-virtual:'+g.id,'circle-dashed',g.title,label]);
    for(const field of g.fields)rows.push(['lc-virtual:'+g.id+':'+field.id,'braces',g.title+' · '+field.name,label+' · '+field.id]);
  }
  return rows;
}
function lcEntryLinks(orbit=false){
  const stock=orbit?btn('lc-topic:stock',icon('package',17)+'库存扣减 · 6 种交错'+icon('arrow-right',14),'lc-lead'):
    btn('lc-stock-trace:race',icon('activity',17)+'库存分配 · 并发时序'+icon('arrow-right',14),'lc-lead');
  const topics=Object.entries(lcTopics).slice(orbit?1:0);
  return '<section class="lc-hub panel-paper">'+stock+'<span class="grow"></span><span>交互示例</span>'+
    topics.map(([key,[name,i]])=>btn('lc-topic:'+key,icon(i,15)+name)).join('')+'</section>';
}
