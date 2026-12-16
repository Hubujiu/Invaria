// Traverse actual import sites backwards. Each link still points from an
// importer to an imported file. Tests are terminal nodes, never intermediate.
function candidatePaths(info,target,hops=2) {
  const queue=[target],next=new Map([[target,{depth:0}]]);
  const groups={entry:[],test:[],direct:[]};
  for(const id of queue) {
    const depth=next.get(id).depth+1;
    if(depth>hops) continue;
    for(const [source,line] of info.reverse[id]||[]) {
      if(next.has(source)||info.typingOnly[source]?.includes(line))continue;
      const path=info.files[source];
      next.set(source,{to:id,line,depth});
      if(/(^|\/)test_[^/]+\.py$/.test(path))groups.test.push(source);
      if(isTest(path))continue;
      if(info.declarations[source])groups.entry.push(source);
      if(depth===1)groups.direct.push(source);
      queue.push(source);
    }
  }
  const tokens=filename(info.files[target]).slice(0,-3).split('_').filter(w=>w.length>2);
  const affinity=id=>tokens.filter(t=>filename(info.files[id]).includes(t)).length;
  for(const ids of Object.values(groups))ids.sort((a,b)=>next.get(a).depth-next.get(b).depth||
    affinity(b)-affinity(a)||info.files[a].localeCompare(info.files[b]));
  return {groups,next};
}
function pathSteps(plan,source) {
  if(source==null||!plan.next.has(source))return [];
  const out=[];
  let id=source;
  while(id!=null) {
    const edge=plan.next.get(id);out.push({id,...edge});id=edge.to;
  }
  return out;
}
const routeNames={entry:'接口',test:'测试',direct:'导入方'};
function makePlan(info,target,hops,origin) {
  const found=candidatePaths(info,target,hops);
  const pick=Object.fromEntries(Object.entries(found.groups).map(([k,ids])=>[k,ids[0]??null]));
  const keys=Object.keys(routeNames);
  const group=keys.find(k=>found.groups[k].includes(origin))||keys.find(k=>found.groups[k].length)||'entry';
  if(found.groups[group].includes(origin)) pick[group]=origin;
  return {...found,pick,group,hops,target,query:'',limit:28};
}
function openRoute(target,origin=null,hops=2,group=null) {
  if(!S.saleor.files[target])return;
  if(S.dialog) closeDialog(true);
  const plan=makePlan(S.saleor,+target,hops===4?4:2,origin);
  if(Object.hasOwn(routeNames,group)){
    plan.group=group;
    if(plan.groups[group].includes(origin))plan.pick[group]=origin;
  }
  S.route=plan;S.saleorMode='route';S.saleorFile=plan.target;
  S.page='saleor';S.mobileNav=false;
  render();syncUrl();$('.page-scroll').scrollTop=0;
}
function routeUrl() {
  const p=S.route;
  return '#saleor/route/'+p.target+'/'+(p.pick[p.group]??'none')+'/'+p.hops+'/'+p.group;
}
function candidateTitle(id) {
  const meta=S.saleor.declarations[id];
  if(meta)return meta.slice(0,2).map(x=>x[0]).join(' · ')+(meta.length>2?' …':'');
  return filename(S.saleor.files[id]);
}
function routeList() {
  const info=S.saleor,p=S.route;
  const match=p.query.toLowerCase().trim().split(/\s+/);
  const list=p.groups[p.group].filter(id=>match.every(t=>(candidateTitle(id)+' '+info.files[id]).toLowerCase().includes(t)));
  return `<div class="index-list-header"><strong>${routeNames[p.group]}候选</strong><span class="grow"></span><span>${list.length} 项 · 短路径优先</span></div>
    <div class="route-list">${list.slice(0,p.limit).map(id=>btn('pick-route:'+id,
      icon(p.group==='entry'?'route':p.group==='test'?'flask-conical':'file-code',16)+
      '<span class="pair"><strong>'+esc(candidateTitle(id))+'</strong><small>'+esc(info.files[id])+'</small></span><span class="hop-count">'+p.next.get(id).depth+' 层</span>',
      'file-row '+(p.pick[p.group]===id?'selected':''),info.files[id])).join('')||
      '<p class="no-links">当前范围没有匹配项。可切换类别、清空筛选或扩大查找范围。</p>'}
      ${list.length>p.limit?btn('more-routes','再看 '+Math.min(40,list.length-p.limit)+' 项','button soft full'):''}</div>`;
}
function readRoute() {
  const info=S.saleor,p=S.route,id=p.pick[p.group];
  const steps=pathSteps(p,id);
  if(!steps.length)return emptyPanel('route','这个范围内没有找到路径','索引覆盖 Python 文件中的显式导入。可以扩大范围，或回到文件详情查看其他依赖。',
    p.hops===2?'route-depth:4':'sfile:'+p.target,p.hops===2?'扩大到 4 层':'查看文件详情');
  const graph=steps.map(({id,line},i)=>{
    const name=info.files[id],last=i===steps.length-1;
    const c=last?'purple':!i&&p.group==='test'?'orange':i?'teal':'blue';
    const label=last?'目标文件':i===0?routeNames[p.group]+'文件':'中间依赖';
    const iconName=last?'focus':!i&&p.group==='test'?'flask-conical':i?'blocks':'route';
    return `<div class="route-step ${last?'destination':''}">
      <span class="route-marker">${tile(iconName,c,19)}</span>
      <div class="route-copy"><div class="route-head"><strong>${esc(filename(name))}</strong>${tag(label,c)}</div>
        <div class="file-path">${esc(name)}</div>
        ${last?btn('sfile:'+id,'打开文件详情'+icon('arrow-right',15),'text-link'):
          btn('show-sfile:'+id+':'+line,'<span class="mono">L'+line+'</span><code>'+highlight(info.samples[id][line])+'</code>'+icon('expand',14),'import-line','查看 '+filename(name)+' 第 '+line+' 行')}
      </div>
    </div>`;
  }).join('');
  return `<div class="block-heading"><h3>${icon('waypoints',17)}这条路径经过 ${steps.length} 个文件</h3>${tag(steps.length-1+' 次导入','purple')}</div>
    <p>从上往下读，每个文件都直接导入了下一个。点击行号核实导入语句。</p>
    <div class="route-flow">${graph}</div>
    <div class="learning-note">${icon('info',17)}<p>${p.group==='test'?'测试文件导入了相关代码。还需要阅读断言并运行用例，才能确定覆盖了什么。':'最短导入路径只提供排查线索。要确认实际调用，需要继续看使用位置和运行证据。'}</p></div>`;
}
function routePage() {
  const p=S.route,info=S.saleor;
  const controls=btn('copy-route',icon('link-2',15)+'复制路径链接','button ghost')+
    btn('handoff',icon('download',16)+'导出交接单','button primary-button');
  return `<div class="page-scroll"><div class="page-wrap wide-wrap route-page">
    ${btn('sfile:'+p.target,icon('arrow-left',15)+'返回文件详情','text-link gray-text lab-return')}
    ${pageHeader('从改动追到入口与测试',esc(info.files[p.target])+' · '+short(info.rev),controls)}
    <div class="index-grid">
      <section class="page-card route-options">
        <div class="block-heading"><h3>查找范围</h3><div class="segmented">${[2,4].map(n=>btn('route-depth:'+n,n+' 层内',p.hops===n?'selected':'')).join('')}</div></div>
        <div class="route-tabs">${Object.entries(routeNames).map(([k,name])=>btn('route-group:'+k,name+' <span>'+format(p.groups[k].length)+'</span>',p.group===k?'active':'')).join('')}</div>
        <label class="file-filter">${icon('search',16)}<input id="route-filter" placeholder="筛选类名或文件路径" value="${esc(p.query)}" autocomplete="off"></label>
        <div id="route-options">${routeList()}</div>
      </section>
      <section class="page-card route-view">${readRoute()}</section>
    </div>
    <div class="map-caption">${icon('git-commit-horizontal',15)}按文件级导入查找，跳过显式 TYPE_CHECKING 分支。接口候选来自定义 GraphQL 变更方法的文件。交接单包含各类别当前选中的路径。</div>
  </div></div>`;
}
function handoffMarkdown(info,p) {
  const target=info.files[p.target];
  const link=(id,line)=>'['+info.files[id]+(line?'#L'+line:'')+']('+info.source+'/blob/'+info.rev+'/'+info.files[id].split('/').map(encodeURIComponent).join('/')+(line?'#L'+line:'')+')';
  const output=['# Saleor 变更交接单','', '本次关注 '+link(p.target)+ '。','',
    '索引版本为 `'+info.rev+'`。在 '+p.hops+' 层内反向查找 Python 导入，跳过显式 TYPE_CHECKING 分支。','',
    '## 建议先读',''];
  const first=new Set();
  for(const [group,label] of Object.entries(routeNames)){
    const id=p.pick[group], steps=pathSteps(p,id);
    if(first.has(id)&&id!=null)continue;
    if(id!=null)first.add(id);
    output.push('### '+label+'路径','');
    if(!steps.length)output.push('当前范围没有相应路径。请继续检查动态加载、配置与调用方。','');
    for(const [i,s] of steps.entries()){
      output.push((i+1)+'. '+link(s.id,s.line)+(s.line?' 导入下一文件':' 是目标文件')+'。');
      if(s.line)output.push('   `'+info.samples[s.id][s.line].replaceAll('`',"'")+'`');
    }
    output.push('');
  }
  output.push('## 修改前后要核对','',
    '- [ ] 在实际使用位置确认 '+filename(target)+' 的行为、调用条件和异常分支。',
    '- [ ] 核对断言，新增能复现风险的测试，并在修复前后运行。',
    '- [ ] 记录提交、输入、运行命令与输出。检查标准变化需要单独复核。','',
    '这些路径只表示静态导入。本交接单未运行 Saleor 测试，也无法排除其他影响。','');
  return output.join('\n');
}
