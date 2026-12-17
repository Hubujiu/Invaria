function domainMatches(q){
  const out=[];
  for(const c of projectChains)for(const n of DATA.businessFlows[c.id].nodes)if(n.id!==n.step){
    out.push(['chain:'+c.id+':'+n.step+':branch~'+n.id,'git-fork',n.label,c.title+' · '+n.caption]);
  }
  for(const [key,op] of Object.entries(DATA.stockOperations))out.push(['dm-open:'+op.entity+':methods:'+key,'layers',op.module+'.'+op.name,op.owner+' · '+op.title]);
  for(const c of projectChains)for(const e of domain.entryPoints[c.id]){
    out.push(['chain:'+c.id+':'+e.starts+':api','route',e.op||e.title,c.title+' · '+(e.op?'POST /graphql/':e.call)]);
  }
  for(const [key,model] of Object.entries(S.saleor.orm.entities)){
    const label=entityLabel(key),base=key+' · '+model.table;
    out.push(['dm-open:'+key,'database',label,base]);
    for(const m of S.saleor.behavior?.classes[key]||[])out.push(['dm-open:'+key+':methods:'+key+'.'+m.name,'braces',key+'.'+m.name+'()',label+' · 声明方法 · '+m.file]);
    if(q.length>1)for(const f of model.fields){
      const title=key+'.'+f.name,description=label+' · '+(domain.fieldLabels[f.name]||f.name)+' · '+(f.column?model.table+'.'+f.column:'关联表 '+(f.through||''));
      if(q.split(/\s+/).every(w=>(title+' '+description).toLowerCase().includes(w)))out.push(['dm-open:'+key+':fields:'+f.name,'braces',title,description]);
    }
  }
  for(const [key,cls] of Object.entries(S.saleor.orm.classes)){
    if(schemaOf(key))continue;
    const target=Object.keys(S.saleor.orm.entities).find(k=>domainClass(k).parents.includes(key));
    if(target)out.push(['dm-open:'+target+':tree:'+key,'list-tree',key,'父类 · '+entityLabel(key)+' · '+cls.module]);
  }
  return out;
}
function entityPage(){
  const orm=S.saleor.orm,models=Object.values(orm.entities);
  const controls=menuTabs([['all','全部'],['mapped','关联功能'],['drift','结构差异'],['unknown','待核实']],lens.tableFilter,'dm-filter','筛选实体');
  return pageFrame(heading('实体与表',`${models.length} 张实体表 · ${format(models.reduce((n,v)=>n+v.fields.length,0))} 个属性 · Django ${esc(orm.django)} · ${short(orm.pin)}`,
    btn('dm-view:db',icon('database-zap',16)+'核对数据库','button ghost')+btn('dm-view:refs',icon('network',16)+'表关系','button ghost'))+
    `<div class="compare-grid entity-grid"><section class="panel-paper match-paper">
      <div class="entity-searchbar">${pgSearch('entity-search','实体、表名、字段或模块',lens.finder)}${controls}</div>
      <div class="match-body entity-list" id="entity-results">${entityRows()}</div></section>
      <aside class="node-insight panel-paper" tabindex="-1"><div class="insight-pad domain-pane">${entityDetail(null,'')}</div></aside></div>`,'detail-pg');
}
function chainsOf(key,field=''){
  return projectChains.flatMap(c=>{
    const ids=c.steps.filter(id=>domain.fieldLinks[id]?.some(link=>link.entity===key&&(!field||link.fields.includes(field))));
    const branches=DATA.businessFlows[c.id].nodes.filter(n=>n.entities?.some(link=>link.entity===key&&(!field||link.fields.includes(field))));
    const steps=[...new Set([...ids,...branches.map(n=>n.step)])];
    return steps.length?[{c,ids:steps,branches,direct:ids}]:[];
  });
}
function entityRows(){
  const terms=lens.finder.toLowerCase().trim().split(/\s+/);
  const list=Object.entries(S.saleor.orm.entities).map(([key,m])=>{
    const label=entityLabel(key),intro=[key,label,m.table,m.app,saleorLabels[m.app]].join(' ').toLowerCase();
    const fields=m.fields.filter(f=>terms.every(t=>(intro+' '+(key+'.'+f.name+' '+m.table+'.'+f.column+' '+(domain.fieldLabels[f.name]||'')).toLowerCase()).includes(t)));
    const diff=compareTable(key),chains=chainsOf(key);
    if(!fields.length&&!diff.rows.some(r=>terms.every(t=>(intro+' '+r.column).toLowerCase().includes(t))))return;
    if(lens.tableFilter==='drift'&&!diff.different||lens.tableFilter==='unknown'&&!diff.uncertain||lens.tableFilter==='mapped'&&!chains.length)return;
    const direct=terms.every(t=>intro.includes(t)),field=!direct&&fields[0];
    const rank=(direct?0:5)+(chains.length?0:2)+(m.app==='product'?-1:0)+(key==='Product'?-1:0);
    return {key,m,label,chains,field,diff,rank};
  }).filter(Boolean).sort((a,b)=>a.rank-b.rank||a.key.localeCompare(b.key));
  if(!list.length)return '<p class="d-note">没有匹配项。可尝试其他表名或切换到全部实体。</p>';
  const differences=list.reduce((n,r)=>n+r.diff.different,0);
  return `<div class="db-totals">${list.length} 张表 · ${differences} 列差异 · 按当前来源</div>`+list.map(({key,m,chains,field,diff})=>{
    const preferred=lens.tableFilter==='drift'||lens.tableFilter==='unknown'?'db':'fields';
    const firstDiff=diff.rows.find(z=>lens.tableFilter==='unknown'?z.unknowns.length:['missing','extra','changed'].includes(z.status));
    const detail=preferred==='db'?firstDiff?.column:field?.name;
    return btn('dm-entity:'+key+':'+preferred+':'+(detail||''),`<span class="pair"><b>${labelWithKey(key)}</b><small>${esc(m.table)}${field?'.'+esc(field.column||field.name):''}</small>
    <small>${m.fields.length} 个属性 · ${chains.length?chains.length+' 条功能链路':'暂未关联功能'}${lens.db.has(key)?' · 自选结构':''}</small></span>
    ${diff.different?tag(diff.different+' 差异','orange'):diff.uncertain?tag('待核实'):''}${icon('chevron-right',14)}`,'entity-item '+(lens.entity===key?'picked':''),'','aria-pressed="'+(lens.entity===key)+'"');
  }).join('');
}
function linkedSteps(key,field=''){
  const links=chainsOf(key,field);
  return `<div class="d-section"><h3>${field?'使用此属性的步骤':'相关功能链路'}</h3>
    ${links.length?links.map(({c,direct,branches})=>`<div class="step-mapping"><b>${esc(c.title)}</b><div class="d-flex">${direct.map(id=>btn('chain:'+c.id+':'+id+':data~'+key+'~fields~'+field,esc(businessSteps[id].label)+icon('arrow-up-right',12),'d-chip')).join('')}</div>
      ${branches.length?'<details class="d-fold"><summary>具体业务分支 · '+branches.length+' 处'+icon('chevron-down',13)+'</summary><div class="d-flex">'+branches.map(n=>btn('chain:'+c.id+':'+n.step+':branch~'+n.id,icon('git-branch',12)+esc(n.label),'d-chip')).join('')+'</div></details>':''}</div>`).join(''):'<p class="d-note">当前还没有标注对应步骤。</p>'}
    <p class="d-note">按业务角色整理，列出已收录的使用位置。尚未标注的读取和写入可能存在。</p></div>`;
}
function linkedLocks(key){
  const items=[];
  for(const c of projectChains)for(const path of DATA.transactions[c.id].paths){
    for(const [idx,g] of path.groups.entries())for(const [i,l] of g.locks.entries()){
      if(!l.models.includes(key))continue;
      const id=l.step||g.steps[0]||path.groups.slice(idx+1).find(v=>v.steps.length)?.steps[0]||c.steps.at(-1);
      const snippet=g.steps.length?businessSteps[id].label:g.title;
      const label=c.title+(DATA.transactions[c.id].paths.length>1?' · '+path.title:'')+' / '+snippet;
      items.push(btn('chain:'+c.id+':'+id+':tx~'+path.id+'~'+g.id+'~'+i,icon('lock',14)+`<span>${esc(label)}<small>${esc(l.title)} · ${esc(g.title)}</small></span>${icon('arrow-up-right',13)}`,'d-line'));
    }
  }
  if(!items.length)return '';
  return `<details class="d-fold"><summary>${icon('lock',15)}哪些操作会锁定 ${esc(key)} · ${items.length} 处${icon('chevron-down',14)}</summary><div>${items.join('')}</div></details>`;
}
// Show short structural paths only when the catalogue has no direct link.
// They remain navigation hints and are never fed to the impact classifier.
function nearbyModels(key){
  const nodes=S.saleor.orm.entities;
  const edges=new Map(Object.keys(nodes).map(k=>[k,[]]));
  for(const [source,model] of Object.entries(nodes))for(const f of model.fields){
    if(!edges.has(f.target)||f.target===source)continue;
    const relation={source,target:f.target,name:f.name,via:f.column||f.through||f.name,reference:f.targetColumn||''};
    edges.get(source).push({...relation,next:f.target});
    edges.get(f.target).push({...relation,next:source});
  }
  const seen=new Set([key]),found=[];
  let frontier=[{key,path:[]}];
  for(let level=0;level<2&&!found.length;level++){
    const next=[];
    for(const state of frontier)for(const e of edges.get(state.key)){
      if(seen.has(e.next))continue;
      seen.add(e.next);
      const path=[...state.path,e],links=chainsOf(e.next);
      if(links.length)found.push({key:e.next,path,links});
      else next.push({key:e.next,path});
    }
    frontier=next;
  }
  return found;
}
function nearbyHint(key){
  const results=nearbyModels(key);
  if(!results.length)return '<p class="d-note">还没有标注使用它的功能。可查看相邻表，或从实体源码追踪导入方。</p>';
  const render=m=>`<div class="near-path"><div class="d-flex">${entityChip(m.key,'refs')}<span>${esc(entityLabel(m.key))}</span></div>
    ${m.path.map(e=>btn('dm-entity:'+e.source+':fields:'+e.name,esc(e.source+'.'+e.via+' → '+e.target+(e.reference?'.'+e.reference:'')), 'text-link mono')).join('')}
    <div class="d-flex">${m.links.map(({c,ids})=>btn('chain:'+c.id+':'+ids[0]+':data~'+m.key+'~fields',esc(c.title)+icon('arrow-up-right',12),'d-chip')).join('')}</div></div>`;
  return `<details class="d-fold"><summary>${icon('waypoints',14)}从相邻实体查找功能 · ${results.length} 个方向${icon('chevron-down',14)}</summary><div>
    <p class="d-note">当前实体尚无直接标注。按最短路径展示至多两层模型关系，下面的功能使用相邻实体，不能据此判断它们也会读写本表。</p>
    ${results.map(render).join('')}</div></details>`;
}
function entityDetail(c,id){
  const key=lens.entity,m=schemaOf(key),cl=domainClass(key),links=fieldLinksFor(id),contains=links.some(z=>z.entity===key);
  const d=compareTable(key);
  const scopes=c?`<div class="entity-caps">${links.map(({entity})=>btn('dm-entity:'+entity,esc(entityLabel(entity)),'d-chip '+(key===entity?'selected':''))).join('')}</div>${!contains?'<p class="d-note">正在沿关系查看其他实体。选择上方实体可回到本步骤。</p>':''}`:'';
  const heading=`<div class="entity-heading"><div class="d-flex"><h3>${labelWithKey(key)}</h3>
    ${cl.auto?tag('关联表'):''}<span class="grow"></span>${c?ib('dm-open:'+key+':'+lens.view+':'+dataPosition()[2],'expand','在实体目录打开') : ''}
    ${cl.file?ib('show-sfile:'+S.saleor.keys.get(cl.file)+':'+cl.line,'file-code','实体声明 · '+cl.file+' · L'+cl.line):''}</div>
    <div class="d-flex">${btn('dm-view:db',icon('database',14)+esc(m.table),'text-link mono')}<small>${m.fields.length} 属性 · ${tableSchema(key).columns.length} 列</small>${d.different?btn('dm-view:db',d.different+' 列差异','tag orange'):''}</div>
    ${!c?'<div class="d-flex">'+chainsOf(key).map(({c,ids,direct,branches})=>btn('chain:'+c.id+':'+ids[0]+':data~'+key+'~fields'+(direct.length?'':'~via~'+branches[0].id),esc(c.title)+icon('arrow-up-right',12),'d-chip')).join('')+'</div>':''}
    </div>`;
  const nearby=!c&&!chainsOf(key).length?nearbyHint(key):'';
  const body=lens.view==='methods'?methodBrowser(key):lens.view==='tree'?inheritanceView(key):lens.view==='refs'?relationsView(key):lens.view==='db'?tableView(key):fieldsView(key,id);
  return `${scopes}${heading}${nearby}<div class="subviews">${menuTabs(entityViews(key),lens.view,'dm-view','查看实体与表')}</div>${body}${linkedLocks(key)}${linkedSteps(key)}`;
}
function fieldSummary(f,key){
  if(!f)return '';
  const label=key==='Product'&&f.name==='name'?'商品名称':domain.fieldLabels[f.name]||f.name;
  if(key==='Product'&&f.name==='name')return label+' · 1 至 '+f.max+' 个字符';
  if(f.relation)return label+' → '+entityLabel(f.target);
  const summary=f.primary?'主键':f.max?'最多 '+f.max+' 个字符':f.null?'可为 NULL':'不可为 NULL';
  return label+' · '+summary;
}
function fieldRows(){
  const key=lens.entity,m=schemaOf(key);
  const terms=lens.searchField.toLowerCase().trim().split(/\s+/);
  const fields=m.fields.filter(f=>terms.every(t=>[f.name,f.column,f.kind,f.db,domain.fieldLabels[f.name],f.owner].join(' ').toLowerCase().includes(t)));
  return fields.map(f=>btn('dm-field:'+f.name,`<span><b>${esc(f.name)}</b><small>${esc(fieldSummary(f,key))}</small></span>
    <span class="mono">${esc(f.db||f.kind)}<small>${esc(f.column||f.through||'')}</small></span>${icon('chevron-right',13)}`,
    'field-item '+(lens.field===f.name?'selected':''))).join('')||'<p class="d-note">未找到此属性或列。</p>';
}
function fieldsView(key,id){
  const m=schemaOf(key),stepFields=fromStep(key,id),f=m.fields.find(v=>v.name===lens.field)||m.fields[0];
  const stepList=stepFields.length?stepFields:[f.name,...m.fields.filter(v=>!v.primary&&v!==f).map(v=>v.name)].slice(0,7);
  const focusKeys=stepList.includes(f.name)?stepList:[f.name,...stepList];
  return `<div class="d-section d-attr">
    <div class="d-flex"><b>${stepFields.length?'本步关注的属性':'选择属性'}</b>
      <span class="grow"></span><label class="all-attrs"><span>全部 ${m.fields.length} 个属性</span>${icon('chevron-down',13)}
      <select id="${ormControl('field-jump')}" aria-label="选择任意属性">${m.fields.map(v=>'<option value="'+esc(v.name)+'" '+(v===f?'selected':'')+'>'+esc(v.name+' · '+fieldSummary(v,key))+'</option>').join('')}</select></label></div>
    <div class="d-flex field-chips">${focusKeys.map(name=>btn('dm-field:'+name,esc(name),'d-chip mono '+(name===f.name?'selected':''))).join('')}</div>
    ${fieldCard(key,m,f)}</div>
    <details class="d-fold"><summary>${icon('list',15)}全部属性与列 · ${m.fields.length}${icon('chevron-down',14)}</summary>
      <div>${pgSearch(ormControl('field-search'),'属性、列、类型或声明类',lens.searchField)}<div id="${ormControl('field-results')}">${fieldRows()}</div></div></details>
    ${constraintList(key,m)}${linkedSteps(key,f.name)}`;
}
function paramSources(key,name){
  const refs=[];
  for(const [type,links] of Object.entries(domain.paramLinks))for(const [arg,address] of Object.entries(links)){
    if(address!==key+'.'+name)continue;
    const args=DATA.interfaces.inputs[type]?.fields||DATA.interfaces.ops[type]?.args;
    const p=args?.find(a=>a.name===arg);
    if(p)refs.push({file:DATA.interfaces.file,line:p.line,label:type+'.'+arg+' · '+p.type+' · '+(p.required?'必传':'可选')});
  }
  return refs;
}
function fieldCard(key,m,f){
  const owner=f.owner||key,cl=domainClass(owner),addr=key+'.'+f.name;
  const row=compareTable(key).rows.find(r=>r.column===f.column);
  const apiRefs=paramSources(key,f.name),defs=domain.domainRules[addr]||[];
  const origin=cl?.file?[{file:cl.file,line:f.line||cl.line,label:f.line?'声明于 '+owner+'.'+f.name:'模型定义 · '+owner}]:[];
  const flags=[
    f.primary?'主键':f.unique?'单列唯一':'',f.index?'有索引':'',f.editable===false?'不可编辑':'',
    f.digits?'精度 '+f.digits+'，小数位 '+f.scale:'',f.default!==undefined?'默认值 '+f.default:'',
    f.dbDefault!==undefined?'数据库默认声明 '+f.dbDefault:''
  ].filter(Boolean);
  const relation=f.target?`<div class="d-flex"><b>${({one:'一对一',foreign:'多对一',many:'多对多'})[f.relation]||'关联'}</b>
    ${entityChip(f.target)}${f.through?'经 '+entityChip(f.through):''}
    ${f.onDelete?'<small>ORM 删除策略 '+esc(f.onDelete)+'</small>':''}${f.dbConstraint===false?tag('未建数据库外键'):''}</div>`:'';
  const via=f.column?`<div class="field-layer"><span>表列</span><div>${btn('dm-column:'+f.column,esc(m.table+'.'+f.column)+icon('arrow-up-right',12),'text-link mono')}
    <p class="d-value">${row?.actual?esc(dbSignature(row.actual)):'当前结构未列出此列'}</p>
    <small>${esc(dbCaption(key))}</small> ${row?statusTag(row):''}</div></div>`:'';
  const property=f.relation==='many'?'通过中间表关联':esc(f.db||f.kind)+(f.null?' · 允许 NULL':' · 禁止 NULL')+(f.blank?' · 允许空值':' · 校验时不可为空');
  return `<article class="field-card">
    <div class="d-flex"><h3>${esc(fieldSummary(f,key))}</h3>${tag(esc(f.kind),'blue')}</div>
    ${defs.map(d=>'<p>'+esc(d.text)+'</p>').join('')}
    ${apiRefs.length?'<div class="field-layer"><span>接口</span><div>'+originRows(apiRefs)+'</div></div>':''}
    <div class="field-layer"><span>实体</span><div><div class="d-flex"><b class="mono">${esc(addr)}</b>${btn('dm-entity:'+key+':tree:'+owner,icon('list-tree',13)+(owner===key?'继承树':'来自 '+esc(owner)),'text-link')}</div>
      <p class="d-value">${property}</p>${flags.length?'<p class="d-note">'+esc(flags.join(' · '))+'</p>':''}
      ${f.validators?.length?'<div class="d-flex">'+f.validators.map(v=>'<code>'+esc(v)+'</code>').join('')+'</div>':''}
      ${f.choices?.length?'<p class="d-note">可选值 '+esc(f.choices.join('、'))+(f.moreChoices?' 等':'')+'</p>':''}
      ${originRows(origin)}${!f.line?'<small>'+(f.primary?'Django 自动提供主键或关系表字段。':'此属性由框架、外部基类或动态声明提供。')+'</small>':''}</div></div>
    ${via}${relation}${defs.map(d=>originFold(d.source,d.label+' · 校验来源')).join('')}
    ${key==='Product'&&apiRefs.length?originFold(domain.validationPath,'创建时如何校验并保存'):''}
    ${addr==='Product.name'?nameExamples():''}
    ${row&&(row.status!=='same'||row.unknowns.length)?driftDetail(key,row):''}
    </article>`;
}
function nameExamples(){
  return `<div class="d-section"><h3>名称边界实测</h3><p class="d-note">调用当前版本的 Django 字段 clean()。仅检查名称字段，整次创建还须通过其他校验。</p>
    <div class="boundary-examples">${S.saleor.orm.nameChecks.map(v=>`<span class="${v.passed?'accept':'reject'}"><b>${esc(v.label)}</b><small>${v.passed?'通过':'拒绝 · '+esc(v.code)}</small></span>`).join('')}</div>${nameReport(false)}</div>`;
}
function constraintList(key,m){
  const cl=domainClass(key),groups=[...m.constraints,...m.indexes];
  if(!groups.length)return '';
  const refs=Object.entries(cl.meta||{}).filter(([k])=>['constraints','unique_together','indexes','index_together'].includes(k)).map(([label,line])=>({file:cl.file,line,label}));
  return `<details class="d-fold"><summary>${icon('key-round',15)}模型索引与组合约束 · ${groups.length}${icon('chevron-down',14)}</summary>
    <div>${groups.map(g=>`<div class="d-constraint"><b>${esc(g.type)}</b> <code>${esc(g.name||'')}</code><div class="d-flex">${g.fields.map(name=>m.fields.some(f=>f.name===name)?btn('dm-field:'+name,esc(name),'d-chip mono'):esc(name)).join('')}</div>
    ${g.condition?'<small>'+esc(g.condition)+'</small>':''}${g.nullsDistinct===false?'<small>NULL 也参与唯一性比较</small>':''}</div>`).join('')}${originRows(refs)}</div></details>`;
}
function entityChip(key,view='fields',field=''){
  return schemaOf(key)?btn('dm-entity:'+key+':'+view+':'+field,icon('database',13)+esc(key),'d-chip'):tag(esc(key)+' · 外部');
}

function inheritanceView(key){
  const classes=S.saleor.orm.classes;
  const focus=lens.base,cls=domainClass(focus);
  const children=Object.entries(classes).filter(([,info])=>info.parents.includes(focus)).map(([k])=>k);
  const box=k=>{
    const item=classes[k];
    const fields=Object.keys(item.declared||{});
    const className=k.length>21?esc(k).replace(/([a-z])([A-Z])/g,'$1<wbr>$2'):esc(k);
    return btn('dm-class:'+k,`<span class="class-name"><small>${item.abstract?'«abstract»':item.auto?'«generated»':item.file?'class':'«framework»'}</small>${className}</span>
      ${fields.length?'<span class="class-fields">'+esc(fields.slice(0,3).join(' · '))+(fields.length>3?' …':'')+'</span>':''}`,'class-box '+(focus===k?'selected':''));
  };
  const layers=[[key]];
  while(layers.at(-1).some(k=>classes[k].parents.length)){
    const next=[...new Set(layers.at(-1).flatMap(k=>classes[k].parents))];
    layers.push(next);
  }
  layers.reverse();
  const graph=layers.map((level,i)=>{
    let joins='';
    if(i){
      const parents=layers[i-1];
      const segments=level.flatMap((child,ci)=>classes[child].parents.map(parent=>{
        const px=(parents.indexOf(parent)+.5)*100/parents.length,cx=(ci+.5)*100/level.length;
        return `<path d="M ${cx} 34 V 18 H ${px} V 7" fill="none" stroke="currentColor" stroke-width="1.25" vector-effect="non-scaling-stroke"/>`;
      })).join('');
      joins=`<div class="extends-links"><svg viewBox="0 0 100 34" preserveAspectRatio="none" aria-hidden="true">${segments}</svg>
        ${parents.map((p,j)=>'<i style="left:'+((j+.5)*100/parents.length)+'%"></i>').join('')}</div>`;
    }
    return joins+'<div class="uml-level" style="grid-template-columns:repeat('+level.length+',minmax(0,1fr))">'+level.map(box).join('')+'</div>';
  }).join('');
  const attrs=Object.entries(cls.declared||{}).sort((a,b)=>a[1]-b[1]);
  const fields=schemaOf(key).fields.filter(f=>f.owner===focus);
  const autoSource=cls.auto&&domainClass(cls.auto);
  const bases=cls.parents.length?' extends '+cls.parents.join(', '):'';
  return `<div class="d-section"><h3>父类与子类</h3>
    <p class="d-note">空心箭头指向父类。选择任意父类，查看它提供的属性和所有直接子类。Saleor 使用 Python，允许多个父类。</p>
    <div class="class-tree"><div class="uml-diagram" style="min-width:${Math.max(...layers.map(row=>row.length))*123}px">${graph}</div></div>
    <div class="class-info"><code>${cls.abstract?'abstract ':''}class ${esc(focus+bases)}</code><small>${esc(cls.module)}</small>
      ${cls.file?sourceAnchor(cls.file,cls.line):autoSource?.file?'<p>由 '+esc(cls.auto)+' 的关系字段自动生成。</p>'+sourceAnchor(autoSource.file,autoSource.line):'<p class="d-note">框架提供的基类，源码在当前仓库之外。</p>'}
      ${fields.length?'<h3>提供给 '+esc(key)+' 的属性</h3><div class="d-flex">'+fields.map(f=>btn('dm-field:'+f.name,esc(f.name)+icon('arrow-up-right',12),'d-chip mono')).join('')+'</div>':''}
      ${attrs.length?originFold(attrs.map(([label,line])=>({label,file:cls.file,line})),'本类声明'):''}
      ${children.length?`<h3>直接子类 · ${children.length}</h3><div class="d-flex subclass-list">${children.map(k=>btn(schemaOf(k)?'dm-entity:'+k+':tree':'dm-class:'+k,esc(k),'d-chip mono '+(k===key?'selected':''))).join('')}</div>`:'<p class="d-note">当前索引中没有其他直接子类。</p>'}
    </div></div>`;
}
function relationsView(key){
  const m=schemaOf(key),models=S.saleor.orm.entities;
  const outbound=m.fields.filter(f=>f.target).map(f=>({source:key,f}));
  const incoming=Object.entries(models).flatMap(([source,entity])=>entity.fields.filter(f=>f.target===key).map(f=>({source,f})));
  const arrowRow=({source,f},inbound=false)=>{
    const dest=inbound?source:f.target,first=entityLabel(dest),target=models[dest];
    const local=f.column||f.name,foreign=f.targetColumn||'id';
    const kind=({foreign:'多 → 一',one:'一 → 一',many:'多 ↔ 多'})[f.relation]||'引用';
    const text=source+'.'+local+' → '+f.target+'.'+foreign;
    const verified=compareTable(source).rows.find(r=>r.column===f.column)?.actual?.references;
    const linked=verified?.table===f.targetTable&&verified?.column===f.targetColumn;
    const label=f.through?'经 '+f.through:linked?'外键已核对':f.dbConstraint===false?'模型关联':'外键待核对';
    return `<div class="relation-row">
      <div class="relation-lead">${tag(kind,'blue')}<small>${esc(label)}</small></div>
      ${btn('dm-entity:'+source+':fields:'+f.name,esc(text)+icon('arrow-up-right',12),'text-link mono')}
      <div class="d-flex">${target?btn('dm-entity:'+dest+':refs',icon('database',13)+esc(first)+' · '+esc(target.table)+icon('chevron-right',12),'d-chip'):tag(esc(dest)+' · 外部')}
        ${f.through&&models[f.through]?entityChip(f.through,'refs'):''}</div></div>`;
  };
  return `<div class="d-section"><h3>与当前表直接相关的表</h3>
    <p class="d-note">箭头从引用字段指向目标键。点击连接查看属性，点击表名将它移到中心。外键状态按引用表当前载入的结构核对。</p>
    <div class="er-map">
      <div class="er-card"><span>${incoming.length} 处引用这张表</span><strong>${icon('database',15)} ${esc(m.table)}</strong><code>${icon('key-round',13)} ${esc(m.fields.find(f=>f.primary)?.column||m.primary)}</code><span>从这里关联出去 · ${outbound.length} 处</span></div>
      ${outbound.length?'<h3>'+esc(key)+' 关联到</h3><div class="er-edges">'+outbound.map(v=>arrowRow(v)).join('')+'</div>':''}
      ${incoming.length?'<h3>引用 '+esc(key)+' 的实体</h3><div class="er-edges">'+incoming.map(v=>arrowRow(v,true)).join('')+'</div>':''}
      ${!outbound.length&&!incoming.length?'<p>没有收录直接关系。</p>':''}
    </div>${constraintList(key,m)}</div>`;
}
document.addEventListener('change',e=>{
  if(['field-jump','lr-field-jump'].includes(e.target.id))dispatchDomain('dm-field',e.target.value);
});
