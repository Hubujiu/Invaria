// Direct declarations and inherited candidates come from a source-only scan.
// The related warehouse service functions remain in their own namespace.
function declaredMethods(key){
  const classes=S.saleor.behavior?.classes||{};
  const queue=new Set([key]),items=[];
  for(const k of queue){
    const group=classes[k]||[];
    for(const m of group)items.push({...m,id:k+'.'+m.name});
    for(const parent of domainClass(k)?.parents||[])queue.add(parent);
  }
  return items;
}
function methodFocus(key,value,step){
  if(Object.hasOwn(DATA.stockOperations,value)&&DATA.stockOperations[value].entity===key)return value;
  const items=declaredMethods(key);
  const match=items.find(item=>item.id===value||item.name===value);
  if(match)return match.id;
  if(key==='Stock')return step==='package'?'fulfill':['allocate','draftAllocate'].includes(step)?'allocate':'decrease';
  return operationsFor(key)[0]?.[0]||items[0]?.id||'';
}
function methodScope(row){
  const labels={transaction:'事务声明',synchronized:'同步保护','transaction-candidate':'疑似事务'};
  const guards=row.guards.map(g=>({file:row.file,line:g.line,label:(labels[g.kind]||'作用域')+' · '+(g.scope==='method'?'方法':'局部块')+' · L'+g.line+'–'+g.end+' · '+g.expression}));
  const locks=row.locks.map(x=>({...x,file:row.file,label:'锁定查询 · '+x.label}));
  const statements=row.expressions.map(x=>({...x,file:row.file}));
  const changes=[...guards,...locks,...statements];
  const where=DATA.businessFlows&&projectChains.flatMap(c=>c.steps.filter(s=>{
    const r=businessSteps[s];
    return r.file===row.file&&r.line>=row.line&&r.line<=row.end;
  }).map(s=>btn('chain:'+c.id+':'+s,esc(c.title+' · '+businessSteps[s].label)+icon('arrow-up-right',11),'d-chip'))).join('');
  return `<div class="d-intro"><div class="d-flex">${tag('静态提取','blue')}<b>${esc(row.owner||'模块函数')}</b><small>L${row.line}–${row.end}</small></div>
    <p><code>${esc(row.symbol)}(${esc(row.arguments.join(', '))})</code></p>
    ${originRows([{file:row.file,line:row.line,label:'声明与方法体'}])}</div>
    <div class="d-section"><h3>当前方法内的保护</h3>
    ${changes.length?originRows(changes):'<p class="d-note">在此方法体与装饰器中没有识别到明确的事务或加锁语句。仍需核对上层调用和数据库行为。</p>'}
    ${locks.length?'<p class="d-note">锁定查询真正执行时才可能取得行锁。</p>':''}
    ${statements.length?'<p class="d-note">数据库表达式要在保存或更新时才会执行，不能由赋值语句推定整段原子性。</p>':''}</div>
    ${where?'<div class="d-flex">'+where+'</div>':''}
    ${originFold(row.branches.map(b=>({...b,file:row.file})),'返回值与异常位置')}
    <p class="d-note">只列声明点和词法范围。父类方法按声明类分列，动态派发、调用路径和框架拦截仍需复核。</p>`;
}
function methodBrowser(key){
  const methods=declaredMethods(key),stock=operationsFor(key).length>0;
  const current=methods.find(m=>m.id===lens.method);
  const intro=stock?stockMethodTabs():'';
  const choices=methods.map(m=>`<option value="${esc(m.id)}" ${lens.method===m.id?'selected':''}>${esc(m.id)}()${m.owner!==key?' · 父类':''}</option>`).join('');
  const select=methods.length?`<label class="fl-choose-method"><span>声明与继承 · ${methods.length} 个方法</span>
    <select id="${ormControl('flow-method')}" aria-label="选择声明方法">${current?'':'<option value="">按方法名查源码</option>'}${choices}</select></label>`:'';
  return intro+select+(current?methodScope(current):stock?stockMethodDetail():'');
}
function operationEvidence(key){
  const data=S.saleor.behavior,method=data.operations[key];
  if(!method)return '';
  const calls=data.callers[key];
  const summary=calls.length?`<h3>直接调用位置 · ${calls.length} 处</h3>${originRows(calls)}`:
    '<p class="d-note">未定位到静态可确认的直接调用。通过对象变量或动态派发调用的情况仍需核对。</p>';
  return `<div class="d-section"><div class="d-flex">${tag('程序提取','blue')}<h3>${esc(method.symbol)}</h3></div>
    ${summary}
    <p class="d-note">在 ${format(data.stats.files)} 个源文件中按导入和名称定位，调用列表排除了测试目录和迁移文件。不会把被调函数的保护范围赋给调用者。</p>
    <details class="d-fold"><summary>展开方法内部的保护与返回位置${icon('chevron-down',14)}</summary><div>${methodScope(method)}</div></details></div>`;
}
document.addEventListener('change',event=>{
  if(['flow-method','lr-flow-method'].includes(event.target.id)&&event.target.value)dispatchDomain('dm-declared',event.target.value);
});
