// A position in the source-backed lenses. The URL stores names, never user
// connection parameters, request contents or imported metadata.
const domain=DATA.domain;
const lensTabs=[['summary','概览'],['api','入口与参数'],['data','实体与表'],['tx','事务与锁'],['tests','测试']];
const dataTabs=[['fields','字段约束'],['tree','继承树'],['refs','表关系'],['db','核对实库']];
const lens={db:new Map(),rule:'runs',finder:'',tableFilter:'all',searchField:'',columnFilter:'all',provider:'postgres'};
const entityLabel=key=>domain.domainLabels[key]||key;
const schemaOf=key=>S.saleor.orm.entities[key];
const domainClass=key=>S.saleor.orm.classes[key];
const labelWithKey=key=>esc(entityLabel(key))+(key===entityLabel(key)?'':' <code>'+esc(key)+'</code>');
function fieldLinksFor(id){
  const selected=id&&S.saleorMode==='chain'&&B.node===id&&businessGraph(getChain(B.chain)).nodes.get(lens.vertex);
  return selected?.step===id&&selected?.entities?selected.entities:domain.fieldLinks[id]||[];
}
const fromStep=(key,id=B.node)=>fieldLinksFor(id).find(l=>l.entity===key)?.fields||[];
const currentEntry=(c,id=B.node)=>domain.entryPoints[c.id].filter(e=>c.steps.indexOf(e.starts)<=c.steps.indexOf(id)).at(-1);
function activePath(c){
  const paths=DATA.transactions[c.id].paths;
  if(c.id==='checkout'&&lens.path==='entry'){
    // These requests return during the common read and validation phase.
    // Keep only steps reached by this request, without choosing a payment route.
    const ix=businessGraph(c),run=ix.graph.scenarios.find(s=>s.id===lens.scenario);
    if(run?.family==='entry'){
      if(ix.entryPath?.run!==run.id){
        const sample=DATA.checkoutExits.cases.find(v=>v.id===run.proof);
        const request=paths[0].groups.find(g=>g.id==='request');
        ix.entryPath={id:'entry',run:run.id,title:'入口校验',summary:'此请求在支付分流之前返回，未进入建单事务。',
          groups:[{...request,title:sample.title,detail:sample.summary,source:sample.source,
            steps:request.steps.filter(id=>run.walk.includes(id))}]};
      }
      return ix.entryPath;
    }
  }
  return paths.find(p=>p.id===lens.path)||paths[0];
}
const groupFor=(c,id=B.node)=>activePath(c).groups.find(g=>g.steps.includes(id));
const stepGroup=c=>activePath(c).groups.find(g=>lens.group===g.id)||groupFor(c)||activePath(c).groups[0];
const sqlGroupName={atomic:'原子事务',outside:'事务外',after:'提交后',read:'读取'};
function fieldAcrossViews(key,from,detail,to){
  const fields=schemaOf(key).fields;
  if(from==='fields'&&to==='db')return fields.find(f=>f.name===detail)?.column||'';
  if(from==='db'&&to==='fields')return fields.find(f=>f.column===detail)?.name||'';
  return '';
}
function setEntityFocus(key,view='fields',detail='',step=B.node){
  if(!Object.hasOwn(S.saleor.orm.entities,key))key=fieldLinksFor(step)[0]?.entity||'Product';
  const entity=schemaOf(key);
  lens.entity=key;
  lens.view=entityViews(key).some(t=>t[0]===view)?view:'fields';
  lens.method=methodFocus(key,detail,step);
  lens.base=lens.view==='tree'&&Object.hasOwn(S.saleor.orm.classes,detail)?detail:key;
  lens.field=entity.fields.find(f=>f.name===detail||f.column===detail)?.name||fromStep(key,step)[0]||(key==='Product'?'name':entity.fields.find(f=>f.name!=='id')?.name)||entity.fields[0].name;
  lens.column=lens.view==='db'&&/^[A-Za-z_]\w*$/.test(detail)?
    entity.fields.find(f=>f.name===detail)?.column||detail:'';
  lens.searchField='';lens.columnFilter='all';
}
function openLens(z='',keep=false){
  const c=getChain(B.chain);
  if(c.id==='checkout'&&z.startsWith('race~'))return selectStockTrace(c,...z.split('~').slice(1));
  const [main,via]=z.split('~via~');
  const parts=main.split('~'),route=parts[0]==='branch'?parts:via?['branch',...via.split('~')]:null;
  z=parts[0]==='branch'?'summary':main;
  const [tab,key,view,detail,path,group,lock]=z.startsWith('tx~')?['tx','','','',...z.split('~').slice(1)]:z.split('~');
  lens.tab=lensTabs.some(t=>t[0]===tab)?tab:'summary';
  lens.path=DATA.transactions[c.id].paths.find(p=>p.id===(keep?lens.path:path))?.id||DATA.transactions[c.id].paths[0].id;
  if(route&&route[4]==='payment'&&c.id==='checkout')lens.path='payment';
  selectBranch(c,route?.[1]||B.node,route?.[2]||'',route?.[3]??-1);
  lens.group=activePath(c).groups.find(g=>g.id===group)?.id||'';
  lens.evidence=lock==='evidence'&&groupCases(c,stepGroup(c)).length>0;
  lens.lock=lock!==''&&Number.isInteger(+lock)&&stepGroup(c)?.locks[+lock]?+lock:-1;
  setEntityFocus(key,view,detail);
}
function dataPosition(){
  const selected=({fields:lens.field,tree:lens.base,db:lens.column,methods:lens.method})[lens.view]||'';
  return [lens.entity,lens.view,selected];
}
function lensPosition(){
  const compact=S.saleorMode==='entities';
  if(!compact&&lens.tab==='race')return '/race~'+lens.stockTrace+'~'+lens.stockFrame;
  if(!compact&&flowRoute())return flowRoute();
  const path=!compact&&lens.path!==DATA.transactions[B.chain].paths[0].id?lens.path:'';
  const params=compact?dataPosition():lens.tab==='tx'?['tx',lens.group?lens.path:path,lens.group,lens.evidence?'evidence':lens.lock>=0?lens.lock:'']:
    [lens.tab,...(lens.tab==='data'?dataPosition():path?['','','']:[]),path];
  const id=params.join('~').replace(/~+$/,'');
  return compact?id:(id==='summary'?'':'/'+id+branchSuffix());
}
function dispatchDomain(a,x,y,z){
  if(S.dialog?.type==='lcOrm'&&!['dm-open','dm-name-report'].includes(a))return modalDomain(a,x,y,z);
  const c=getChain(B.chain);
  const standalone=S.saleorMode==='entities';
  let keepLeft=true,keepRight=false,historyMode='replace';
  switch(a){
    case 'dm-tab':changeProjection(c,x);break;
    case 'dm-fold':lens.compact=!lens.compact;keepLeft=false;keepRight=true;break;
    case 'dm-path':{
      if(lens.path===x)return;
      const n=businessSelection(c);
      lens.path=x;
      selectBranch(c,n.path&&n.path!==x?B.node:n.id);
      changeProjection(c,'tx');
      break;
    }
    case 'dm-api':B.node=x;openLens('api',true);break;
    case 'dm-group':{
      const g=activePath(c).groups.find(g=>g.id===x);
      const id=g.locks[+y]?.step||g.steps.find(id=>id===B.node)||g.steps[0];
      // Inspecting another scope must not change the branch we came from.
      // An explicit step click still focuses that step in the catalog.
      if(!branchContext()&&id&&id!==B.node){B.node=id;openLens('tx',true);}
      lens.tab='tx';lens.group=x;lens.evidence=y==='evidence';lens.lock=Number.isInteger(+y)?+y:-1;break;
    }
    case 'dm-tests':if(x===B.node)changeProjection(c,'tests');else {B.node=x;openLens('tests',true);}break;
    case 'dm-declared':
      lens.method=methodFocus(lens.entity,x,B.node);lens.view='methods';historyMode='push';break;
    case 'dm-method':
      if(!Object.hasOwn(DATA.stockOperations,x))return;
      if(!standalone)lens.tab='data';
      setEntityFocus(DATA.stockOperations[x].entity,'methods',x,standalone?'':B.node);historyMode='push';break;
    case 'dm-class':lens.base=x;break;
    case 'dm-open':return goCatalog('entities',x+'~'+(y||'fields')+'~'+(z||''));
    case 'dm-view':{
      if(x==='tree')lens.base=lens.entity;
      const mapped=fieldAcrossViews(...dataPosition(),x);
      if(x==='db'&&lens.view!=='db')lens.column=mapped;
      if(x==='fields'&&mapped)lens.field=mapped;
      lens.view=x;lens.searchField='';lens.columnFilter='all';break;
    }
    case 'dm-entity':
      if(!standalone)lens.tab='data';
      setEntityFocus(x,y,z,standalone?'':B.node);
      historyMode='push';break;
    case 'dm-field':lens.field=x;lens.view='fields';break;
    case 'dm-column':lens.column=x;lens.view='db';lens.columnFilter='all';break;
    case 'dm-dbfilter':lens.columnFilter=x;keepRight=true;break;
    case 'dm-filter':lens.tableFilter=x;keepLeft=false;keepRight=true;break;
    case 'dm-sql':lens.provider=x;keepRight=true;break;
    case 'dm-sql-copy':return copyText(workbenchSQL(lens.provider,schemaOf(lens.entity).table));
    case 'dm-db-read':return readLocalStructure(lens.entity);
    case 'dm-db-use':return applyStructure(lens.entity);
    case 'dm-db-reset':lens.db.delete(lens.entity);lens.column='';lens.columnFilter='all';break;
    case 'dm-dictionary':return download(schemaOf(lens.entity).table+'-workbench.json',workbenchDictionary(schemaOf(lens.entity).table,tableSchema(lens.entity).columns));
    case 'dm-request':return copyText(exampleRequest(DATA.interfaces.ops[x]));
    case 'dm-standards':return goCatalog('standards',x);
    case 'dm-rules':lens.rule=x;break;
    case 'dm-name-report':return download('saleor-product-name.json',DATA.nameProof);
    case 'dm-lint-report':return download('saleor-ruff.json',DATA.lintRun);
    case 'dm-export-tests':return download('saleor-test-results.json',DATA.qualityRuns);
    case 'dm-export-ordering':return download('saleor-ordering.json',DATA.orderingProof);
    case 'dm-export-locks':return download('saleor-lock-observations.json',DATA.lockProof);
    default:return;
  }
  if(!standalone&&S.saleorMode==='chain'&&businessGraph(c).nodes.get(lens.vertex)?.step!==B.node)selectBranch(c,B.node);
  const left=$('.match-body')?.scrollTop,right=$('.node-insight')?.scrollTop;
  render();syncUrl(historyMode);
  if(keepLeft&&$('.match-body'))$('.match-body').scrollTop=left||0;
  if(keepRight&&$('.node-insight'))$('.node-insight').scrollTop=right||0;
  if(a==='dm-sql'&&$('#db-bridge'))$('#db-bridge').open=true;
  if(!keepRight)focusCatalog(true);
  if(a==='dm-fold')focusCatalog();
  if(a==='dm-class')scrollDomainCard('.class-info');
  if(a==='dm-group'&&lens.lock>=0)scrollDomainCard('.lock-detail.highlight');
}
function scrollDomainCard(selector){
  const parent=$('.node-insight'),el=$(selector);
  if(!el||!parent)return;
  const head=$('.lens-head');
  if(parent.scrollHeight>parent.clientHeight)parent.scrollTop=Math.max(0,parent.scrollTop+el.getBoundingClientRect().top-parent.getBoundingClientRect().top-(head?.offsetHeight||0)-10);
  else el.scrollIntoView({block:'start'});
}
function originRows(refs,withText=false){
  return '<div class="origin-rows">'+refs.filter(r=>r?.file&&r.line).map(r=>{
    const id=S.saleor.keys.get(r.file);
    if(id===undefined)return '';
    return btn('show-sfile:'+id+':'+r.line,`<span class="origin-text"><b>${esc(r.label||filename(r.file))}</b><small>${esc(r.file.replace(/^saleor\//,''))} · L${r.line}</small>${withText&&r.text?'<code>'+esc(r.text)+'</code>':''}</span>${icon('arrow-up-right',14)}`,'origin-row');
  }).join('')+'</div>';
}
function originFold(refs,label='依据与源码',open=false){
  if(!refs?.length)return '';
  return `<details class="d-fold" ${open?'open':''}><summary>${icon('file-code',14)} ${label} · ${refs.length} 处${icon('chevron-down',14)}</summary>${originRows(refs,true)}</details>`;
}
function entryTag(e){
  return e.op?'<b class="req-method">POST</b> <code>/graphql/</code> <strong>'+esc(e.op)+'</strong>':'<b>'+esc(e.kind)+'</b> '+esc(e.title);
}
function groupCases(c,g){
  return DATA.lockProof?.cases.filter(item=>item.chain===c.id&&item.paths.includes(activePath(c).id)&&item.groups.includes(g.id))||[];
}
function pathGraph(c){
  if(lens.tab!=='tx')return businessCanvas(c);
  const t=DATA.transactions[c.id],path=activePath(c);
  const controls=path.id==='entry'?tag('支付分流前返回','neutral'):
    t.paths.length>1?menuTabs(t.paths.map(p=>[p.id,p.title]),path.id,'dm-path','执行路径'):'<small>'+c.steps.length+' 个步骤</small>';
  const parts=path.groups.map((g,i)=>{
    const entry=domain.entryPoints[c.id].find(e=>g.steps.includes(e.starts));
    const locksAt=step=>{
      const buttons=g.locks.map((l,j)=>l.step===step?btn('dm-group:'+g.id+':'+j,icon('lock',12)+esc(l.title),'d-lock '+(lens.tab==='tx'&&lens.group===g.id&&lens.lock===j?'hit':'')):'').join('');
      return buttons?'<div class="lock-row">'+buttons+'</div>':'';
    };
    const cases=groupCases(c,g);
    const label=sqlGroupName[g.kind];
    const selected=lens.tab==='tx'&&stepGroup(c)===g;
    const probe=cases.length?btn('dm-group:'+g.id+':evidence',icon('activity',13)+(cases[0].id==='reprice'?'重算短锁实测':'实测时序'),'probe-link'):'';
    const header='<div class="scope-title">'+btn('dm-group:'+g.id,`<b>${label}</b><span>${esc(g.title)}</span>${icon('chevron-right',14)}`,'d-group-head')+probe+'</div>';
    const phase=id=>{
      const note=domain.savepointPositions[c.id+'.'+path.id+'.'+id];
      const step=plainNode(c,id,c.steps.indexOf(id));
      const inner=note?btn('show-sfile:'+S.saleor.keys.get(note.file)+':'+note.line,icon('layers',12)+esc(note.label)+icon('arrow-up-right',11),'inner-label'):'';
      return '<div class="scope-step '+(note?'inner-scope':'')+'">'+inner+step+locksAt(id)+'</div>';
    };
    return (i?joinPipe():'')+(entry?btn('dm-api:'+entry.starts,icon('route',15)+entryTag(entry)+icon('chevron-right',14),'d-entry'):'')+
      `<section class="d-group ${g.kind} ${selected?'scope-active':''}">${header}
        ${g.steps.map((id,j)=>(j?joinPipe():'')+phase(id)).join('')}${locksAt(null)}</section>`;
  }).join('');
  return `<div class="match-heading flow-heading">${flowTabBar(true)}${btn('dm-fold',lens.compact?'展开详情':'精简步骤','text-link')}</div>
    <div class="fl-controls tx-choices"><span>${esc(c.actor)}发起</span>${controls}</div>
    <div class="match-body scope-graph ${lens.compact?'compact-flow':''}"><div class="scope-track">${parts}</div></div>`;
}
function dataOverview(c,id){
  const e=currentEntry(c,id),g=groupFor(c,id),links=domain.fieldLinks[id],tests=DATA.quality.chains[c.id].steps[id];
  return `<div class="summary-stack">
    ${btn('dm-tab:api',icon('route',16)+'<span>'+entryTag(e)+'</span>'+icon('chevron-right',14),'d-line')}
    ${virtualLinks(c,id)}
    <div class="summary-models"><h3>实体与表</h3>${links.map(({entity,fields},i)=>{
      const f=schemaOf(entity);
      return btn('lc-orm:'+entity+':fields:'+fields[0],icon('database',15)+`<span>${labelWithKey(entity)}<small>${esc(f.table)}</small></span>${!i?'<small>'+esc(fieldSummary(f.fields.find(z=>z.name===fields[0]),entity))+'</small>':''}`+icon('arrow-up-right',14),'d-line');
    }).join('')}</div>
    ${btn('dm-tab:tx',icon('lock',16)+'<span>'+sqlGroupName[g.kind]+' · '+esc(g.title)+'<small>'+esc(DATA.transactions[c.id].summary)+'</small></span>'+icon('chevron-right',14),'d-line')}
    ${btn('dm-tab:tests',icon('flask-conical',16)+'<span>本步测试 · '+tests.tests.length+' 项<small>'+esc(tests.summary)+'</small></span>'+testChip(tests.tests)+icon('chevron-right',14),'d-line')}
  </div>`;
}
function chainInsight(c,n,index){
  const id=c.steps[index],g=stepGroup(c);
  if(lens.tab==='race'&&c.id==='checkout')return stockTracePanel(c);
  if(lens.tab==='summary'&&(lens.vertex!==id||lens.scenario))return branchInsight(c);
  const back=branchContext()?btn('dm-tab:summary',icon('corner-up-left',13)+'返回'+esc(businessSelection(c).label)+(lens.scenario?' · 第 '+(lens.visit+1)+' 步':''),'text-link'):lens.tab==='tx'&&!g.steps.length?'中间处理':'业务步骤 · '+(index+1);
  const top=`<div class="lens-head"><div class="insight-position">${btn('chain-back',icon('arrow-left',15)+'链路图','back-graph')}${back}<span class="grow"></span>${btn('smod:'+n.module,icon('folder',14)+esc(saleorLabels[n.module]||n.module)+icon('chevron-right',13),'text-link')}</div>
    <h2>${esc(lens.tab==='tx'&&(!g.steps.length||!g.steps.includes(id))?g.title:n.label)}</h2>${menuTabs(lensTabs,lens.tab,'dm-tab','查看节点')}</div>`;
  const contents=()=>{switch(lens.tab){
    case 'api':return apiPanel(c,id);
    case 'data':return entityDetail(c,id);
    case 'tx':return transactionPanel(c,g);
    case 'tests':return stepTests(c,id);
    default:return summaryInsight(c,n,index);
  }};
  return `<div class="insight-pad domain-pane">${top}<div class="lens-body">${contents()}</div></div>`;
}

const exampleRequest=op=>JSON.stringify({query:op.request,variables:op.variables},null,2);
function paramRows(name,args,visited=[]){
  const info=DATA.interfaces,links=domain.paramLinks[name]||{};
  const ranked=p=>p.deprecated?5:p.required?0:links[p.name]?.endsWith('.name')?1:links[p.name]?2:p.child?3:4;
  return `<div class="arg-list">${[...args].sort((a,b)=>ranked(a)-ranked(b)).map(p=>{
    const [entity,field]=(links[p.name]||'').split('.');
    const code=btn('show-sfile:'+S.saleor.keys.get(info.file)+':'+p.line,'<b>'+esc(p.name)+'</b> <code>'+esc(p.type)+'</code>'+icon('arrow-up-right',12),'arg-source',name+'.'+p.name+' · L'+p.line);
    const tagRow=p.deprecated?tag('已弃用'):p.required?tag('必传','orange'):tag('可选');
    const linked=entity?ormButton(entity,field,links[p.name],'fields','text-link'):'';
    const desc=p.default!==undefined?'<small>默认值 '+esc(JSON.stringify(p.default))+'</small>':'';
    const child=p.child&&!visited.includes(p.child)?info.inputs[p.child]:null;
    return `<div class="arg-row"><div class="d-flex">${code}${tagRow}${desc}${linked}</div>
      ${child?`<details ${!visited.length?'open':''}><summary>${icon('chevron-down',13)}${esc(p.child)} · ${child.fields.length} 个字段</summary>${paramRows(p.child,child.fields,[...visited,name])}</details>`:''}</div>`;
  }).join('')}</div>`;
}
function apiPanel(c,id){
  const e=currentEntry(c,id),op=DATA.interfaces.ops[e.op],steps=domain.entryPoints[c.id];
  const start=businessSteps[e.starts];
  const overview=`${virtualLinks(c,id)}${steps.length>1?menuTabs(steps.map((entry,i)=>[entry.starts,'请求 '+(i+1)+' · '+entry.title]),e.starts,'dm-api','请求顺序'):''}
    <div class="d-intro"><div class="d-flex">${entryTag(e)}</div><p>${esc(e.description)}</p>
    ${e.permission?'<code>'+esc(e.permission)+'</code>':''}
    ${id!==e.starts?btn('dm-api:'+e.starts,icon('corner-up-left',13)+'入口步骤 · '+esc(start.label),'text-link'):''}</div>`;
  if(!op)return overview+`<div class="d-section"><h3>调用签名</h3><pre class="d-code">${esc(e.call)}</pre>${sourceAnchor(e.file,e.line)}</div>
    <div class="d-section"><h3>入口的输入与结果</h3>${nodeProperties(start,e.starts)}</div>`;
  const refs=[...domain.entrySources,{file:DATA.interfaces.file,line:op.line,label:op.method+'.'+op.name+' → '+op.returns},
    {file:start.file,line:start.line,label:'入口步骤的实现'}];
  if(c.id==='draftCheck')refs.push({file:DATA.interfaces.file,line:DATA.interfaces.canFinalize.line,label:'计算字段 canFinalize'});
  return overview+`<div class="d-section">
    <div class="d-flex"><h3>请求示例</h3><span class="grow"></span>${btn('dm-request:'+e.op,icon('copy',14)+'复制请求体','text-link')}</div>
    <pre class="d-code">${esc(op.request)}\n\n${esc(JSON.stringify(op.variables,null,2))}</pre>
    <p class="d-note">查询与变量按当前 GraphQL 定义校验。将示例 ID 换成实际值后再调用，此处不会发送请求。</p>
    ${originFold(refs,'路由、接口与实现')}</div>
    <div class="d-section"><h3>参数与实体</h3>
    <p class="d-note">必传标记来自接口定义。字段校验还可能在业务逻辑、模型或数据库发生。点击参数查看定义，点击右侧字段查看校验。</p>
    ${paramRows(op.name,op.args)}</div>`;
}
function observationCard(test,open=false){
  return `<details class="d-fold replay-card" ${open?'open':''}><summary>${icon('activity',15)}${esc(test.title)}${icon('chevron-down',14)}</summary><div>
    <p>${esc(test.summary)}</p><div class="lane-caption">A · 结算服务　 B · 并发连接</div>
    <ol class="lane-seq">${test.steps.map(step=>`<li class="actor-${step.actor}"><b>${step.actor}</b><span>${esc(step.action)}<small>${esc(step.observed)}</small></span></li>`).join('')}</ol>
    ${originFold(test.source,'重放位置')}</div></details>`;
}
function transactionPanel(c,g){
  const tx=DATA.transactions[c.id],path=activePath(c),cases=groupCases(c,g);
  const replay=cases.length?`<div class="d-section"><div class="d-flex"><h3>两个连接的实测过程</h3>${tag(esc(DATA.lockProof.engine),'teal')}</div>
    <p class="d-note">${esc(DATA.lockProof.scope)}</p>
    <p class="d-note">${esc(DATA.lockProof.method)}</p>${cases.map(test=>observationCard(test,test.id==='race'||cases.length===1||lens.evidence&&test===cases[0])).join('')}
    ${btn('dm-export-locks',icon('download',14)+'下载完整观测记录','text-link')}</div>`:'<p class="d-note">这个区段按固定版本源码标注，尚未收录并发实测。</p>';
  const why=g.source.filter(r=>/atomic|transaction\.|on_commit|select_for_update/.test(r.match));
  const blockers=g.locks.map((l,i)=>({l,i})).sort((a,b)=>Number(b.i===lens.lock)-Number(a.i===lens.lock));
  return `${lens.evidence?replay:''}<div class="d-intro"><strong>${esc(path.id==='entry'?path.summary:tx.summary)}</strong>${path.id!=='entry'&&tx.paths.length>1?'<p>'+esc(path.title)+' · '+esc(path.summary)+'</p>':''}</div>
    <div class="tx-strip">${path.groups.map((z,j)=>btn('dm-group:'+z.id,`<small>${j+1} · ${sqlGroupName[z.kind]}</small>${esc(z.title)}`,z.kind+(z===g?' active':''))).join('')}</div>
    <div class="d-section"><div class="d-flex">${tag(sqlGroupName[g.kind],g.kind==='atomic'?'teal':'neutral')} <h3>${esc(g.title)}</h3></div>
      <p>${esc(g.detail)}</p>
      ${g.steps.length?'<div class="d-flex">'+g.steps.map(id=>btn('focus-node:'+id,esc(businessSteps[id].label),'d-chip'+(id===B.node?' selected':''))).join('')+'</div>':''}
      ${why.length?originRows(why.slice(0,3)):''}
      ${originFold(g.source,'按执行顺序查看源码')}</div>
    ${blockers.length?`<div class="d-section"><h3>加锁位置与保护对象</h3>${blockers.map(({l,i})=>`<div class="lock-detail ${lens.lock===i?'highlight':''}">
      <div class="d-flex">${icon('lock',14)}<b>${esc(l.title)}</b>${l.step?'<small>'+esc(businessSteps[l.step].label)+'</small>':''}</div>
      <p>${esc(l.detail)}</p>
      <div class="d-flex">${l.models.map(k=>ormButton(k)).join('')}</div>
      ${originFold(l.source,'锁的实现',lens.lock===i)}</div>`).join('')}</div>`:''}
    ${!lens.evidence?replay:''}
    <div class="d-section"><h3>如何读图</h3><p class="d-note">蓝绿色边框标出同一个原子写入范围。分开的框可分别提交或回滚。事务外指在所示写入块之外，内部还可能短暂开启其他事务。锁标记表示已追到的显式锁或框架取锁点。未标记处仍可能有数据库隐式锁。</p>
      ${DATA.transactionReferences.map(r=>'<a class="origin-link" href="'+esc(r.url)+'" target="_blank" rel="noopener noreferrer">'+esc(r.title)+icon('external-link',12)+'</a>').join('')}</div>`;
}
