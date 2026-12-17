// Detail cards are views over the same entity and proof objects as the flow.
// A fragment may only address a known member, source, or ORM identifier.
const lrKinds={class:'类',entity:'实体',service:'服务',table:'数据库表',virtual:'虚拟实体'};
const lrIcons={class:'braces',entity:'box',service:'blocks',table:'database',virtual:'circle-dashed'};
const lrSource=(code,label='查看实现',style='lr-source')=>{
  if(!Object.hasOwn(DATA.lens.evidence,code))return '';
  const ref=DATA.lens.evidence[code];
  return btn('lc-code:'+code,icon('code-xml',14)+esc(label)+icon('arrow-up-right',12),style,
    ref.label+' · '+ref.file+' L'+ref.line);
};
const lrTarget=(key,field)=>'lc-ref:'+key+(field?':'+field:'');
function inspectExample(id,member=''){
  if(!Object.hasOwn(DATA.lens.entities,id))return;
  const e=DATA.lens.entities[id];
  const focus=[...e.fields,...e.actions].find(m=>m.id===member);
  openDialog('lcRef',id,focus?.id||'');
}
function inspectCode(id){
  if(!Object.hasOwn(DATA.lens.evidence,id))return;
  openDialog('lcCode',id,DATA.lens.evidence[id].line);
}
function lrBacklinks(key,member='',indirect=false){
  const items=[];
  for(const [topic,study] of Object.entries(DATA.lens.cases))for(const mode of study.modes){
    const match=t=>t.entity===key&&(!member||t.field===member);
    const guard=match(mode.guard);
    const flow=mode.flows.find(match);
    const order=isLensPage()&&LC.topic===topic?[...mode.runs].sort((a,b)=>Number(b.id===LC.run)-Number(a.id===LC.run)):mode.runs;
    const run=order.find(t=>t.steps.some(match));
    if(!guard&&!flow&&!run&&!(mode.root===key&&!member))continue;
    const index=run?.steps.findIndex(match);
    const selection=run?[mode.id,run.id,index].join('~'):mode.id;
    const title=lcTopics[topic][0]+' · '+mode.name;
    items.push(btn('lc-schedule:'+topic+':'+selection,icon(guard?'shield-check':'workflow',14)+
      esc(title)+icon('arrow-up-right',12),'lr-chip',title+(run?' · '+run.label+' T'+(index+1):'')));
  }
  if(!items.length&&!indirect){
    const links=DATA.lens.entities[key].links;
    const via=links.find(l=>l.field===member)||links[0];
    if(via)return lrBacklinks(via.entity,via.field,true);
  }
  const label=indirect?'通过「'+DATA.lens.entities[key].name+'」关联的流程':'相关流程';
  return items.length?`<section class="lr-section"><h3>${esc(label)}</h3><div class="lr-links">${items.join('')}</div></section>`:'';
}
function lrFocusOrigin(id,member){
  if(!isLensPage()||!member)return '';
  const {mode,step}=lcContext();
  const hit=[mode.guard,step,...mode.flows].find(t=>t.entity===id&&t.field===member.id);
  if(!hit?.code||hit.code===member.code)return '';
  return `<div class="lr-origin"><span>${esc(mode.name)} · ${esc(hit.title||hit.label)}</span>
    ${lrSource(hit.code,'相关实现 L'+DATA.lens.evidence[hit.code].line)}</div>`;
}
function lcEntityDialog(id,member){
  const {entities,evidence}=DATA.lens,e=entities[id];
  const source=evidence[e.code];
  const collection=(title,items)=>items.length?`<section class="lr-section"><h3>${title}</h3>
    <div class="lr-members">${items.map(m=>`<div class="lr-member ${member===m.id?'lr-hit':''}" data-member="${esc(m.id)}">
      ${btn(lrTarget(id,m.id),'<b>'+esc(m.name)+'</b><code>'+esc(m.symbol)+'</code>','lr-member-name','','aria-pressed="'+(member===m.id)+'"')}
      ${lrSource(m.code,'L'+evidence[m.code]?.line)}<p>${esc(m.summary)}</p>${member===m.id?lrFocusOrigin(id,m):''}</div>`).join('')}</div></section>`:'';
  const links=e.links.map(link=>btn(lrTarget(link.entity,link.field),
    icon(lrIcons[entities[link.entity].kind],14)+esc(link.label)+icon('arrow-up-right',12),'lr-chip'));
  for(const [key,value] of Object.entries(entities)){
    if(key===id||e.links.some(l=>l.entity===key))continue;
    if(value.links.some(link=>link.entity===id))
      links.push(btn(lrTarget(key),icon('corner-up-left',14)+esc(value.name)+' 引用了这里','lr-chip'));
  }
  const sourceLabel=source?source.origin+(source.revision?' · '+short(source.revision):''):'';
  const body=`<div class="lr-entity" data-entity="${esc(id)}"><div class="lr-intro">
    <div>${tag(lrKinds[e.kind],e.kind==='virtual'?'orange':'purple',lrIcons[e.kind])}<code>${esc(e.symbol)}</code>
      <span class="grow"></span>${lrSource(e.code,e.kind==='virtual'?'参数来源':'查看定义')}</div>
    <p>${esc(e.summary)}</p>${sourceLabel?'<small>'+esc(sourceLabel)+'</small>':''}</div>
    ${collection(e.kind==='table'?'列':'属性',e.fields)}${collection('动作',e.actions)}
    ${links.length?'<section class="lr-section"><h3>关联实体</h3><div class="lr-links">'+links.join('')+'</div></section>':''}
    ${lrBacklinks(id,member)}</div>`;
  return modal(esc(e.name),body,'','medium lr-dialog',lrIcons[e.kind]);
}
function lrCodeLinks(id){
  const refs=new Map();
  const add=(key,member='')=>{
    const e=DATA.lens.entities[key],m=[...e.fields,...e.actions].find(item=>item.id===member);
    const a=lrTarget(key,member);
    refs.set(a,btn(a,icon(lrIcons[e.kind],14)+esc(e.name+(m?' · '+m.name:''))+icon('arrow-up-right',12),'lr-chip'));
  };
  for(const [key,e] of Object.entries(DATA.lens.entities)){
    if(e.code===id)add(key);
    for(const item of [...e.fields,...e.actions])if(item.code===id)add(key,item.id);
  }
  for(const study of Object.values(DATA.lens.cases))for(const mode of study.modes){
    if(mode.model?.code===id)add(mode.guard.entity,mode.guard.field);
    for(const t of [mode.guard,...mode.flows,...mode.runs.flatMap(r=>r.steps)])if(t.code===id||t.predicateCode===id)add(t.entity,t.field);
  }
  return [...refs.values()].join('');
}
function lcCodeDialog(id){
  const {source,file,label,origin,revision,line}=DATA.lens.evidence[id];
  const logs=id==='model'?['Stale','Atomic'].map(config=>btn('lc-proof:'+config,
    icon('flask-conical',14)+config+' · '+(DATA.models[config].status==='fail'?'查看反例':'有限模型通过'),'lr-chip')).join(''):'';
  const links=logs+lrCodeLinks(id);
  const actions=`<span class="source-version">${esc(origin)}${revision?' · '+short(revision):''} · L${line}</span>
    <span class="grow"></span>${btn('lc-copy:'+id,icon('copy',14)+'复制源码','button ghost')}`;
  const body=`<div class="source-shell">${codeLines(source,line)}</div>`;
  const context=`<div class="lr-code-links"><b>${esc(label)}</b>${links}</div>`;
  return modal(esc(file),body,actions,'wide code-dialog','file-code',context);
}

// The preview uses entityDetail itself. Its cursor is scoped to this render so
// the graph's branch, selected visit, filters and transaction tab stay intact.
let ormDialogScope=false;
const ormControl=id=>ormDialogScope?'lr-'+id:id;
function withOrmFocus(position,fn){
  const saved={...lens},prior=ormDialogScope;
  try{
    ormDialogScope=true;
    setEntityFocus(...position.split('~'),'');
    return fn();
  }finally{
    ormDialogScope=prior;
    for(const k of Object.keys(lens))if(!Object.hasOwn(saved,k))delete lens[k];
    Object.assign(lens,saved);
  }
}
function inspectORM(key,view='fields',focus=''){
  if(!S.saleor||!Object.hasOwn(S.saleor.orm.entities,key))return;
  const pos=withOrmFocus([key,view,focus].join('~'),()=>dataPosition().join('~'));
  openDialog('lcOrm',pos);
}
function lcOrmDialog(position){
  return withOrmFocus(position,()=>{
    lens.columnFilter=S.dialog?.columnFilter||'all';
    lens.searchField=S.dialog?.query||'';
    const key=lens.entity;
    const body=`<div class="domain-pane lr-orm" data-entity="${esc(key)}">${entityDetail(null,'')}</div>`;
    const target='dm-open:'+dataPosition().join(':');
    const actions=`<span class="source-version">Saleor · ${short(S.saleor.rev)}</span><span class="grow"></span>
      ${btn(target,icon('database',15)+'在实体目录打开','button ghost')}`;
    return modal(esc(entityLabel(key))+' · Saleor',body,actions,'medium lr-dialog','database');
  });
}
function modalDomain(a,x,y,z){
  const [key,view,detail]=S.dialog.arg.split('~');
  switch(a){
    case 'dm-entity':return inspectORM(x,y,z);
    case 'dm-view':return inspectORM(key,x,fieldAcrossViews(key,view,detail,x));
    case 'dm-method':return inspectORM(DATA.stockOperations[x].entity,'methods',x);
    case 'dm-class':return inspectORM(key,'tree',x);
    case 'dm-field':return inspectORM(key,'fields',x);
    case 'dm-declared':return inspectORM(key,'methods',x);
    case 'dm-column':return inspectORM(key,'db',x);
    case 'dm-dbfilter':captureInspector();S.dialog.columnFilter=x;return renderDialog();
    default:return;
  }
}
function ormButton(key,field='',text='',view='fields',style='lr-chip'){
  if(!S.saleor||!Object.hasOwn(S.saleor.orm.entities,key))return esc(text||key);
  const label=text||key+(field?'.'+field:'');
  return btn('lc-orm:'+key+':'+view+':'+field,esc(label)+icon('arrow-up-right',12),style);
}
function lrBranchEntities(id){
  const refs=fieldLinksFor(id);
  if(!refs.length)return '';
  return '<div class="lr-links">'+refs.map(({entity,fields})=>
    ormButton(entity,fields[0],entityLabel(entity)+' · '+entity)).join('')+'</div>';
}
function lrSourceLinks(file,line){
  if(!line)return '';
  const links=new Map();
  const virtual=virtualSourceLinks(file,line);
  if(virtual)links.set('virtual',virtual);
  const add=(key,focus,view='fields',text='')=>links.set(key+':'+focus,ormButton(key,focus,text,view));
  for(const [key,m] of Object.entries(S.saleor.orm.entities)){
    const c=domainClass(key);
    if(c?.file===file&&c.line===line)add(key,'');
    for(const f of m.fields)if(f.line===line&&domainClass(f.owner)?.file===file)add(key,f.name);
    for(const method of S.saleor.behavior?.classes[key]||[])
      if(method.file===file&&line>=method.line&&line<=method.end)add(key,key+'.'+method.name,'methods',key+'.'+method.name+'()');
  }
  for(const [id,op] of Object.entries(DATA.stockOperations))
    if(op.refs.some(ref=>ref.file===file&&ref.line===line))add(op.entity,id,'methods',op.entity+' · '+op.title);
  for(const c of projectChains)for(const n of DATA.businessFlows[c.id].nodes){
    if(!n.refs.some(r=>r.file===file&&r.line===line))continue;
    const route='chain:'+c.id+':'+n.step+(n.step===n.id?'':':branch~'+n.id);
    links.set(route,btn(route,icon('workflow',14)+esc(c.title+' · '+n.label),'lr-chip'));
  }
  if(!links.size)return '';
  return '<div class="lr-code-links"><b>关联位置</b>'+[...links.values()].join('')+'</div>';
}

// Only link terms with a declared mapping in this particular step or branch.
// Generic noun guesses would turn "order line" into an unrelated order link.
function lrMentions(text,id){
  const words=new Map(),raw=String(text??'');
  for(const {entity,fields} of fieldLinksFor(id)){
    const model=schemaOf(entity);
    if(!model)continue;
    for(const name of fields)words.set(entity+'.'+name,[entity,name,'fields']);
    words.set(entity,[entity,'','fields']);
    words.set(model.table,[entity,'','db']);
    const label=entityLabel(entity);
    if(label.length>1&&label!==entity)words.set(label,[entity,'','fields']);
  }
  if(!words.size)return esc(raw);
  const tokens=[...words.keys()].sort((a,b)=>b.length-a.length);
  const expression=new RegExp(tokens.map(t=>t.replace(/[.*+?^$()|[\]\\{}]/g,'\\$&')).join('|'),'g');
  let result='',last=0;
  const used=new Set();
  for(const m of raw.matchAll(expression)){
    const term=m[0],i=m.index,end=i+term.length;
    if(used.has(term)||/^\w/.test(term)&&(/\w/.test(raw[i-1]||'')||/\w/.test(raw[end]||'')))continue;
    if(['商品','订单','库存'].includes(term)&&/^(行|规格|分配记录)/.test(raw.slice(end)))continue;
    const [key,field,view]=words.get(term);
    result+=esc(raw.slice(last,i))+btn('lc-orm:'+key+':'+view+':'+field,esc(term),'lr-mention',key+(field?'.'+field:''));
    used.add(term);last=end;
  }
  return result+esc(raw.slice(last));
}
