// A virtual entity reuses the same declaration and the same field identity in
// every business route. The current caller changes only the displayed argument.
function virtualLinks(c,id) {
  const items=Object.values(DATA.lens.virtual).filter(g=>g.routes.some(r=>r.chain===c.id&&r.step===id));
  if(!items.length)return '';
  return '<div class="lr-links lv-entry">'+tag('虚拟实体','orange','circle-dashed')+
    items.map(g=>btn('lc-virtual:'+g.id,esc(g.title)+icon('arrow-up-right',12),
      'lr-chip',g.name+'() · '+g.fields.length+' 个业务参数')).join('')+'</div>';
}
function inspectVirtual(id,focus='') {
  if(!Object.hasOwn(DATA.lens.virtual,id))return;
  const group=DATA.lens.virtual[id];
  const field=group.fields.find(f=>f.id===focus);
  if(focus&&!field)return;
  if(S.dialog?.type==='lcVirtual'&&S.dialog.arg===id&&S.dialog.line===focus)return;
  openDialog('lcVirtual',id,focus);
}
function virtualSourceLinks(file,line) {
  const links=[];
  for(const g of Object.values(DATA.lens.virtual)){
    const call=g.calls.find(c=>c.file===file&&c.line===line);
    const fields=g.fields.filter(f=>(g.file===file&&(f.line===line||f.uses.includes(line)))||g.calls.some(c=>{
      const value=c.bindings[f.id];
      if(value.kind==='default')return c===call;
      return c.file===file&&line>=value.line&&line<=value.end;
    }));
    if(call||(g.file===file&&g.line===line))fields.unshift(null);
    for(const field of fields){
      links.push(btn('lc-virtual:'+g.id+(field?':'+field.id:''),
        icon('circle-dashed',13)+esc(g.title+(field?' · '+field.name+(call?'（默认值）':''):'')),'lr-chip','虚拟实体 · '+g.name));
    }
  }
  return links.join('');
}
function virtualDialog(id,focus) {
  const group=DATA.lens.virtual[id];
  const selected=group.fields.find(f=>f.id===focus)||group.fields[0];
  const source=(file,line,label,style='lr-source')=>btn('show-sfile:'+S.saleor.keys.get(file)+':'+line,
    esc(label)+icon('arrow-up-right',12),style,file+' · L'+line);
  const kinds={positional:'位置参数',keyword:'关键字参数',default:'省略 · 用默认值'};
  const argumentsFor=f=>group.calls.map(c=>{
    const value=c.bindings[f.id];
    const arg=value.kind==='default'?f.default:value.text;
    const pointer=value.kind==='default'?c.line:value.line;
    return '<div class="lv-site"><div>'+source(c.file,pointer,c.title+' · L'+pointer)+
      '<small>'+kinds[value.kind]+'</small></div><code>'+esc(arg.replace(/\s+/g,' '))+'</code></div>';
  }).join('');
  const fields=group.fields.map(f=>{
    const active=f===selected;
    const type=f.type+(Object.hasOwn(f,'default')?' = '+f.default:'');
    const related=f.entity?ormButton(f.entity,f.field,'相关字段 · '+f.entity+'.'+f.field):'';
    const reads=f.uses.map(line=>source(group.file,line,'L'+line)).join('');
    const info=active?'<div class="lv-detail"><code>'+esc(type)+'</code><p>'+esc(f.summary)+'</p>'+
      '<div class="lr-links"><small>方法内读取</small>'+reads+related+'</div>'+'<h4>已收录调用 · '+group.calls.length+' 处</h4>'+argumentsFor(f)+'</div>':'';
    return '<div class="lr-member'+(active?' lr-hit':'')+'" data-member="'+esc(f.id)+'">'+
      btn('lc-virtual:'+id+':'+f.id,'<b>'+esc(f.name)+'</b><code>'+esc(f.id)+'</code>',
        'lr-member-name',f.summary,'aria-pressed="'+active+'"')+
      source(group.file,f.line,'声明 L'+f.line)+info+'</div>';
  }).join('');
  const routes=group.routes.map(r=>btn('chain:'+r.chain+':'+r.step+(r.branch?':branch~'+r.branch:''),
    icon('workflow',13)+esc(r.title),'lr-chip')).join('');
  const body='<div class="lr-entity lv-group" data-virtual="'+esc(id)+'">'+
    '<div class="lr-intro"><div>'+
    '<code>'+esc(group.name)+'()</code><span class="grow"></span>'+
    source(group.file,group.line,'完整签名')+'</div>'+
    '<p>'+esc(group.summary)+' 虚拟实体仅将参数归组，源码没有对应的类或表。</p>'+
    '<small>Saleor · '+esc(short(S.saleor.rev))+' · 人工归组，参数来自静态分析</small></div>'+
    '<section class="lr-section"><h3>业务参数 · '+group.fields.length+' / '+group.total+'</h3>'+
    '<div class="lr-members">'+fields+'</div></section>'+
    '<section class="lr-section"><h3>服务与相关流程</h3><div class="lr-links">'+
    ormButton(group.entity,id,'仓储服务 · '+group.name,'methods')+routes+'</div></section></div>';
  const title=esc(group.title)+'<small class="lv-badge">虚拟实体</small>';
  return modal(title,body,'','medium lr-dialog','circle-dashed');
}
