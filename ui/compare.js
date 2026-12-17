const familyText={structure:'链路结构',behavior:'内部变化',scenario:'新增情景',policy:'规则变化',unknown:'待确认',location:'位置调整'};
function auditStamp(r){
  const d=auditNode(r,r.impacts.find(p=>p.chain===r.primary));
  const style=({add:['新增节点','green'],remove:['移除节点','red'],modify:['内部变化','orange'],branch:['分支变化','blue'],
    scenario:['新增情景','purple'],policy:['规则变化','blue'],move:['顺序变化','purple'],replace:['替换节点','blue']})[d.kind]||[changeKinds[d.kind],'neutral'];
  if(d.kind==='add'&&d.after.mode==='async')return tag('新增分支','green');
  return tag(...style);
}
function legendBar(){
  return `<div class="compare-legend"><span><i class="legend-before">−</i>修改前</span><span><i class="legend-after">+</i>修改后</span><span><i class="legend-inside">~</i>内部变化</span>${btn('dialog:legend',icon('circle-help',14),'','图例与判定规则')}</div>`;
}
function reviewDirectory(){
  const available=Object.keys(familyText).filter(k=>auditCases.some(r=>r.categories.includes(k)));
  return pageFrame(heading('变更审查','从受影响的功能链路和步骤开始，逐层查看行为、代码与验证结果。',btn('dialog:legend',icon('layers',16)+'图例与规则','button ghost')+btn('dialog:links',icon('network',16)+'文件关联','button ghost')+btn('dialog:intake',icon('scan-search',16)+'定位新变更','button primary-button'))+
    (incoming?btn('open-impact',icon('file-diff',16)+'<span>继续查看 · '+esc(incoming.label)+'</span>'+tag('尚未验证')+icon('arrow-right',15),'incoming-again'):'')+
    `<div class="pg-filter">${menuTabs([['all','全部 '+auditCases.length],...available.map(k=>[k,familyText[k]])],B.category,'category','变更类型')}
      ${pgSearch('audit-search','搜索链路、变更或提交',B.auditQuery)}</div>
      ${B.group?`<div class="active-scope">${btn('clear-filters',getChain(B.group).title+icon('x',15),'tag purple','清除链路筛选')}</div>`:''}
      <div id="audit-list">${auditListing()}</div>
      <div class="pg-foot">${icon('info',14)}已收录 ${auditCases.filter(r=>r.record.pr).length} 次 Git 提交和 ${auditCases.filter(r=>!r.record.pr).length} 份模型反例。一条记录可以同时涉及结构和内部变化。</div>`);
}
function auditListing(){
  const q=B.auditQuery.toLowerCase().trim().split(/\s+/);
  const items=auditCases.filter(r=>(B.category==='all'||r.categories.includes(B.category))&&(!B.group||r.impacts.some(p=>p.chain===B.group))&&q.every(term=>
    [r.title,r.summary,auditNumber(r),r.record.base,r.record.head,...r.record.files.map(f=>f.path),...r.impacts.flatMap(p=>[getChain(p.chain).title,...p.affected.map(id=>businessSteps[id].label)])].join(' ').toLowerCase().includes(term)));
  if(!items.length)return emptyPanel('search','没有匹配的变更','可以按链路名、步骤或提交号重新查找。')+btn('clear-filters','清空筛选','button ghost');
  return `<div class="audit-table panel-paper"><div class="audit-columns audit-thead"><span>变更内容</span><span>受影响的链路与步骤</span><span>证据来源</span><span></span></div>
    ${items.map(r=>{
      const paths=[...r.impacts].sort((a,b)=>Number(b.chain===(B.group||r.primary))-Number(a.chain===(B.group||r.primary)));
      const p=paths[0],extra=paths.length-1;
      return btn('audit:'+r.id+':'+p.chain,`<span class="audit-main"><span class="audit-sub">${auditStamp(r)} <span>${auditNumber(r)} ${r.record.pr?'· '+short(r.record.head):'· 无代码变动'}</span></span><strong>${r.title}</strong></span>
        <span class="audit-where"><span>${getChain(p.chain).title} ${extra?'<small>+'+extra+' 条链路</small>':''}</span><small>${auditPlace(r,p)}${p.affected.length>1?' 等 '+p.affected.length+' 处':''}</small></span>
        <span class="audit-evidence">${icon(evidenceIcon(r),16)}${r.evidence}</span>${icon('chevron-right',16)}`,'audit-columns audit-item');
    }).join('')}</div>`;
}
function currentReviewView(){
  const r=getAudit(B.review);
  const p=r.impacts.find(i=>i.chain===B.chain);
  const c=getChain(p.chain);
  const d=changeAt(p,B.node);
  return {r,p,c,d,n:d.after||d.before,edit:(p.edits||r.edits)[d.id]||{}};
}
function chainPage(){
  const c=getChain(B.chain),index=c.steps.indexOf(B.node),n=businessSteps[B.node];
  const records=byChain(c.id);
  const actions=ib('pin-chain:'+c.id,'bookmark',B.saved.includes(c.id)?'取消固定链路':'固定到侧栏',B.saved.includes(c.id)?'is-fixed':'')+
    ib('chain-export:'+c.id,'download','导出链路说明')+
    (records.length?btn('chain-audits:'+c.id,icon('git-compare',16)+records.length+' 条关联变更','button ghost'):'');
  return pageFrame(crumbs(['chains','功能链路'],c.title)+heading(c.title,esc(c.summary),actions)+
    `<div class="compare-grid plain-chain"><section class="panel-paper match-paper">
      ${pathGraph(c)}
      <div class="match-foot">${icon('route',15)}<span>相关链路</span>${c.next.map(id=>btn('chain:'+id,getChain(id).title+icon('arrow-up-right',13),'text-link')).join('')}</div>
    </section>
    <aside aria-label="链路节点详情" class="node-insight panel-paper" tabindex="-1">${chainInsight(c,n,index)}</aside></div>`,'detail-pg');
}
const stepMode=n=>({async:'异步分支',event:'事件',optional:'可选分支',retry:'重试',branch:'条件分支'})[n.mode];
function plainNode(c,id,i){
  const node=businessSteps[id],count=byChain(c.id,id).length;

  const checks=DATA.quality.chains[c.id].steps[id];


  const nums=String(i+1).padStart(2,'0');
  const picked=B.node===id&&(lens.tab!=='tx'||stepGroup(c).steps.includes(id));
  return `<div class="plain-step"><div class="step-row">${btn('focus-node:'+id,`<span class="node-number">${nums}</span><span class="pair"><strong>${esc(node.label)}${count?'<em>'+count+' 条变更</em>':''}</strong><small>${esc(node.output)}</small></span>${icon('chevron-right',15)}`,
      'chain-step '+(picked?'picked':''),'','aria-pressed="'+picked+'"')}
    ${btn('dm-tests:'+id,icon('flask-conical',15)+'<small>'+'测试 '+checks.tests.length+'</small>','step-tests '+testTone(checks.tests),node.label+' · '+checks.tests.length+' 项关联测试')}</div></div>`;
}
function summaryInsight(c,n,index){
  const related=byChain(c.id,c.steps[index]).sort((a,b)=>Number(b.focus===c.steps[index])-Number(a.focus===c.steps[index]));
  const sources=[[n.file,n.line],...(n.extraSource||[]).map(([f,l])=>['saleor/'+f+'.py',l])];
  return `<div class="summary-detail">${flowDestinations(c,c.steps[index])}${dataOverview(c,c.steps[index])}<div class="section-cut"><h3>输入与结果</h3></div>${nodeProperties({...n,routes:null},c.steps[index])}
    ${n.detail?btn('sstep:0',icon('git-fork',16)+'打开支付分支的库存导览'+icon('arrow-right',15),'action-path'):''}
    ${related.length?`<div class="section-cut"><h3>关联变更</h3>${related.map(r=>btn('audit:'+r.id+':'+c.id+':'+c.steps[index],auditStamp(r)+'<span>'+r.title+'</span>'+icon('chevron-right',15),'audit-jump')).join('')}</div>`:''}
    <div class="section-cut"><h3>实现位置 <small class="mono">${short(S.saleor.rev)}</small></h3>
      ${sources.map(([f,l])=>sourceAnchor(f,l)).join('')}</div>
    <div class="inline-source">${codeLines(S.saleor.code[n.file],n.line,3)}</div>
    ${flowNavigation(c,c.steps[index])}
  </div>`;
}
function sourceAnchor(file,line){
  const id=S.saleor.keys.get(file);
  if(id===undefined)return '';
  return `<div class="anchor-link">${btn('show-sfile:'+id+':'+line,icon('file-code-2',15)+'<span>'+esc(file.replace(/^saleor\//,''))+'<b> · L'+line+'</b></span>','source-anchor','打开 '+file+' 第 '+line+' 行')}${ib('sfile:'+id,'network','文件依赖 · '+filename(file),'',15)}</div>`;
}
function nodeProperties(n,id){
  return `<dl class="node-contract">${Object.entries(fieldTitles).filter(([k])=>n[k]).map(([k,v])=>'<dt>'+v+'</dt><dd>'+(id?lrMentions(n[k],id):esc(n[k]))+'</dd>').join('')}</dl>${nodeExits(n.routes,id)}`;
}
function nodeExits(routes,id){
  const walks=DATA.project.walks?.[id];
  return routes?.length?`<div class="node-exits">${routes.map(e=>{
    const label=`${icon('git-branch',15)} <span>${esc(e.guard)} ${icon('arrow-right',14)} <b>${esc(e.target)}</b></span>`;
    const walk=walks?.[e.id];
    if(!walk)return '<div>'+label+'</div>';
    return `<details class="exit-walk"><summary>${label}${icon('chevron-down',15)}</summary>
       <div class="exit-list">${walk.map(([text,file,line],i)=>btn('show-sfile:'+S.saleor.keys.get(file)+':'+line,
           `<i>${i+1}</i><span>${esc(text)}</span><small>${esc(filename(file))} · L${line}</small>${icon('arrow-up-right',13)}`,'walk-line')).join('')}</div></details>`;
  }).join('')}</div>`:'';
}
function reviewPage(){
  const v=currentReviewView(),{r,p,c}=v;
  const isScene=p.categories.includes('scenario')&&r.record.base===r.record.head&&!r.record.files.length,compare=p.categories.includes('structure');
  const actions=r.local?localReviewActions(r):ib('audit-export:'+r.id,'download','导出本次审查')+
    (r.record.files.length?btn('all-files:0',icon('file-diff',16)+'全部差异 · '+r.record.files.length,'button ghost'):'')+
    btn('dialog:proof:'+r.id,icon(evidenceIcon(r),16)+'查看证据','button primary-button');
  const affected=r.impacts.length>1?`<div class="impact-choices"><span>影响 ${r.impacts.length} 条链路</span>
    ${r.impacts.map(item=>btn('audit:'+r.id+':'+item.chain,getChain(item.chain).title+' <small>第 '+item.affected.map(id=>changeAt(item,id).to||changeAt(item,id).from).join('、')+' 步</small>',
      item.chain===p.chain?'chip-active':'','','aria-pressed="'+(item===p)+'"')).join('')}</div>`:'';
  return pageFrame(crumbs(['reviews','变更审查'],auditNumber(r)+' · '+r.title)+
    `<div class="pg-title audit-heading"><div><div class="audit-title"><h1>${r.title}</h1>${auditStamp(r)}</div>
       <p>${esc(r.summary)}</p></div><div class="page-actions">${actions}</div></div>
     ${affected}
     <div class="compare-grid ${isScene?'scene-grid':''}"><section class="panel-paper match-paper">
       <div class="match-heading"><div><span>${btn('chain:'+c.id+':'+(c.steps.includes(B.node)?B.node:c.steps[0]),icon('route',16)+c.title+icon('arrow-up-right',13),'chain-reference')}</span>
       <small>${p.affected.length>1?p.affected.length+' 处'+(r.local?'关联':'变化'):esc(auditPlace(r,p))}</small></div>
       ${compare?menuTabs([['both','对照'],['before','修改前'],['after','修改后']],B.side,'audit-side','链路版本'):isScene?tag('代码未变','neutral','git-commit-horizontal'):tag(p.categories.includes('policy')?'流程未变':'结构未变','neutral','workflow')}</div>
       ${isScene?raceFigure(v):reviewGraph(v)}
       <div class="match-foot">${isScene?`${icon('git-commit-horizontal',14)}<span class="mono">${short(r.record.base)}</span><span>两次请求 · 同一版本</span>`:legendBar()}
       <i class="grow"></i>${compare&&B.side==='both'||!compare&&!isScene?btn('full-context',icon(B.context?'minimize-2':'maximize-2',14)+(B.context?'只看影响':'完整链路'),'text-link'):''}</div>
     </section>
     <aside aria-label="变更详情" class="node-insight panel-paper" tabindex="-1">${reviewInsight(v)}</aside></div>`,
     'detail-pg '+(affected?'many-impacts':''));
}
function joinPipe(cls=''){return `<div class="join-pipe ${cls}" aria-hidden="true">${icon('chevron-down',13)}</div>`;}
function reviewGraph(v){
  const {r,p}=v;
  if(B.side!=='both'){
    return `<div class="match-body revision-${B.side}"><div class="revision-caption">${B.side==='before'?'− 修改前 · '+short(r.record.base):'+ 修改后 · '+short(r.record.head)}</div>${p[B.side].map((node,i)=>(i?joinPipe():'')+auditBox(v,node.id,B.side)).join('')}</div>`;
  }
  const rows=p.rows;
  const distances=rows.map(row=>row.type==='lanes'||changeAt(p,row.id).changed);
  const visible=rows.map((row,i)=>B.context||row.id===B.node||distances[i]||distances[i-1]||distances[i+1]);
  let content='',previous=false;
  for(let i=0;i<rows.length;i++){
    if(!visible[i]){
      const start=i;
      while(i+1<rows.length&&!visible[i+1])i++;
      content+=(previous?joinPipe('tight'):'')+btn('full-context',icon('ellipsis',16)+' '+(i-start+1)+' 个未变步骤','folded-steps');
      previous=true;continue;
    }
    const row=rows[i];
    if(row.type==='lanes')content+=lanePair(v,row,i>0,i<rows.length-1);
    else{
      const d=changeAt(p,row.id);
      content+=(previous?joinPipe():'')+auditBox(v,row.id);
      if(d.edges.length)content+=d.edges.map(edge=>routeLanes(edge)).join('');
    }
    previous=row.type!=='lanes';
  }
  return `<div class="match-body"><div class="merged-flow">${content}</div></div>`;
}
function auditBox({p},id,side=''){
  const d=changeAt(p,id),n=side?d[side]:d.after||d.before;
  const at=side==='before'?d.from:d.to||d.from;
  const style=side&&d.changed?side:d.kind==='modify'?'inside':d.kind==='policy'||d.kind==='scenario'?'rule':d.kind==='unknown'?'unmapped':'';
  const text=side?(d.kind==='move'||d.kind==='replace'?changeKinds[d.kind]:d.changed?(side==='before'?'修改前':'修改后'):''):p.edits?.[id]?.declarations?.length?'字段约束':d.changed?changeKinds[d.kind]:'';
  return btn('focus-node:'+id,`<span class="node-number">${String(at).padStart(2,'0')}</span><span class="pair"><strong>${esc(n.label)}</strong>${stepMode(n)?'<small>'+stepMode(n)+'</small>':''}</span>
      ${text?'<span class="box-marker">'+(style==='inside'?'~ ':'')+text+'</span>':''}${icon('chevron-right',14)}`,
    'audit-box '+style+(id===B.node?' picked':''),'','aria-pressed="'+(id===B.node)+'"');
}
function lanePair(v,row,start,end){
  const pivot=changeAt(v.p,row.right[0]||row.left[0]);
  const edit=(v.p.edits||v.r.edits)[pivot.id]||{};
  const lane=(list,side)=>{
    const before=side==='before',text=before?'− 修改前':'+ 修改后';
    const nodes=list.map(id=>{
      const d=changeAt(v.p,id),n=d[side];
      return btn('focus-node:'+id,`<span class="lane-label">${String(before?d.from:d.to).padStart(2,'0')} · ${d.kind==='add'&&n.mode==='async'?'新增 · 提交后':changeKinds[d.kind]}</span><strong>${esc(n.label)}</strong>${d.kinds.includes('modify')?'<span class="box-marker">内部变化</span>':''}`,'lane-node '+(B.node===id?'picked':''),'','aria-pressed="'+(B.node===id)+'"');
    }).join(joinPipe('tight'));
    const bypass=btn('focus-node:'+pivot.id,icon('move-right',17)+'<span>'+esc((before?edit.beforeNote:edit.afterNote)||'直接进入下一步')+'</span>','skip-node');
    return `<div class="flow-lane ${side}"><div class="lane-name">${text}</div>${nodes||bypass}</div>`;
  };
  const split=`<svg class="flow-split" viewBox="0 0 400 26" preserveAspectRatio="none" aria-hidden="true"><path d="M200 0V4Q200 12 191 12H105Q96 12 96 21V26"/><path d="M200 0V4Q200 12 209 12H295Q304 12 304 21V26"/></svg>`;
  return `<div class="flow-lanes">${start?split:''}<div class="lanes-row">${lane(row.left,'before')}${lane(row.right,'after')}</div>${end?'<div class="flow-join">'+split+'</div>':''}</div>`;
}
function routeLanes(edge){
  const item=(route,cls)=>'<span class="'+cls+'">'+(route?esc(route.guard)+' → '+esc(route.target):'无此分支')+'</span>';
  return '<div class="route-delta">'+item(edge.before,'before')+item(edge.after,'after')+'</div>';
}
function effectPair(label,a,b,extra=''){
  if(a===b&&a!==undefined)return `<div class="effect-pair"><div class="pair-label">${esc(label)}</div>
    <div class="stable-output">${icon('equal',16)}前后相同 <strong>${esc(a)}</strong></div>${extra}</div>`;
  return `<div class="effect-pair">${label?'<div class="pair-label">'+esc(label)+'</div>':''}
    <div class="effect-grid"><div class="old-value"><small>− 修改前</small><strong>${esc(a??'无此项')}</strong></div><div class="new-value"><small>+ 修改后</small><strong>${esc(b??'无此项')}</strong></div></div>${extra}</div>`;
}
function evidenceIcon(r){
  return ({'隔离执行':'terminal','SQL 实测':'database','TLA+ 反例':'activity','源码推演':'braces','源码对照':'file-diff','规则新增':'shield-check'})[r.evidence]||'info';
}
function sampleData({r,d,edit}){
  if(edit.probe==='stock'){
    return [...DATA.saleorCase.cases].reverse().map(row=>{
      const out=x=>x.observed+' 件 · '+(x.accepted?'通过此项':'库存不足');
      return {label:row.stock.join(' + ')+' 件',input:'两仓各有 '+row.stock.join('、')+' 件，申请 '+row.requested+' 件',a:out(row.before),b:out(row.after),name:'查得库存与判断'};
    });
  }
  if(edit.probe==='cart'){
    const probe=r.record.probe;
    return probe.base.rows.map((a,i)=>{
      const output=o=>o.update?'更新第 '+o.line+' 行':'新建商品行';
      return {label:a.explicit?'指定行':a.force?'强制新建':a.existing===0?'空车':a.existing===1?'唯一匹配':'多行匹配',
        input:'锁内已有 '+a.existing+' 行同规格商品，'+(a.explicit?'指定第 1 行':a.force?'要求新建':'未指定行，允许合并'),
        a:output(a),b:output(probe.head.rows[i]),name:'下一步写入方式'};
    });
  }
  if(edit.probe==='filter'){
    const probe=r.record.probe;
    return probe.base.rows.map((row,i)=>({
      label:row.enabled?'只更新标记项':'不限制',input:'渠道 A 待刷新，渠道 B 未标记。'+(row.enabled?'开启':'关闭')+'筛选',
      a:row.channels.join('、')+' 渠道',b:probe.head.rows[i].channels.join('、')+' 渠道',name:'进入计算的渠道'
    }));
  }
  if(edit.probe==='tax')return [10,0].map(rate=>({label:'税率 '+rate+'%',input:'商品折前 100 元，净运费 10 元，运费税率 '+rate+'%',a:'110 元',b:(110+10*rate/100)+' 元',name:'折前含税总额 · 推演'}));
  return [];
}
function behaviorCard(v) {
  const {d,n,r,edit}=v;
  const samples=sampleData(v),row=samples[B.sample]||samples[0];
  if(row){
    const extra=edit.probe==='stock'?btn('saleor-mode:change',icon('layout-grid',14)+'打开 49 组库存实测矩阵'+icon('arrow-right',14),'sample-more text-link'):'';
    return `<div class="sample-head">${menuTabs(samples.map((item,i)=>[String(i),item.label]),String(B.sample),'sample','输入样例')}</div>
      <div class="sample-input"><span>相同输入</span>${esc(row.input)}</div>
      ${effectPair(row.name,row.a,row.b,extra)}`;
  }
  if(!d.before||!d.after){
    return effectPair(n.mode==='async'?'触发条件与结果':'处理方式',
      edit.beforeNote||d.before?.output||'没有这一步',edit.afterNote||d.after?.output||'不再执行')+
      `<div class="sample-input"><span>${d.before?'原步骤':'新增步骤'}</span>${esc(n.input)} → ${esc(n.output)}</div>`;
  }
  const same=d.before.input===d.after.input&&!d.kinds.includes('policy');
  return (same?`<div class="sample-input"><span>相同输入</span>${esc(n.input)}</div>`:'')+
    d.fields.map(k=>effectPair(fieldTitles[k],d.before[k],d.after[k])).join('')+
    d.edges.map(e=>effectPair('分支',e.before&&e.before.guard+' → '+e.before.target,e.after&&e.after.guard+' → '+e.after.target)).join('')+
    (d.from!==d.to&&d.kinds.includes('move')?effectPair('执行顺序','第 '+d.from+' 步','第 '+d.to+' 步'):'')+
    (d.kinds.includes('relocate')?effectPair('实现位置',d.before.file,d.after.file):'')+
    (d.kinds.includes('renamed')?effectPair('步骤名称',d.before.label,d.after.label):'');
}
// Preserve true pre/post line numbers. Choose an anchored hunk first, then
// offer the unchanged full git patch, including tests and unclassified files.
function chosenHunk(file,needle){
  const hunks=file.patch.split(/(?=^@@ -\d+)/m).slice(1);
  return hunks.find(s=>s.includes(needle))||hunks[0]||'';
}
function compactPatch(file,needle){
  const hunk=chosenHunk(file,needle);
  const [header,...lines]=hunk.trimEnd().split('\n');
  const origin=header.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
  if(!origin)return '';
  let a=+origin[1],b=+origin[2];
  const parsed=lines.map(t=>{
    const plus=t.startsWith('+'),minus=t.startsWith('-');
    return {t,a:plus?'':a++,b:minus?'':b++,plus,minus};
  });
  const match=needle?parsed.findIndex(row=>row.t.includes(needle)):-1;
  const center=match>=0?match:parsed.findIndex(r=>r.plus||r.minus);
  const top=Math.max(0,center-1),last=Math.min(parsed.length,top+10);
  const snippet=parsed.slice(top,last);
  const indent=Math.min(...snippet.filter(t=>t.t.trim().length>1).map(({t})=>t.slice(1).search(/\S/)),55);
  return `<div class="compact-code" tabindex="0" aria-label="Git 变更片段">${snippet.map(({a,b,t,plus,minus})=>
    `<div class="compact-line ${plus?'inserted':minus?'deleted':''}"><span>${a}</span><span>${b}</span><i>${plus?'+':minus?'−':' '}</i><code>${esc(t.slice(1+Math.max(0,indent)))||' '}</code></div>`).join('')}</div>`;
}
function codeBlock({r,edit}){
  const patches=edit.patches||[];
  if(!patches.length)return '';
  const patch=patches[B.patch]||patches[0];
  const index=patch.file??r.record.files.findIndex(f=>f.path===patch.path),file=r.record.files[index];
  if(!file)return '';
  if(!file.patch)return '<p>此文件只有路径记录，没有可展示的差异。</p>';
  const isPolicy=edit.policy;
  return `<section class="inline-patch"><div class="evidence-line"><h3>${isPolicy?'规则差异':'代码差异'}</h3>
    <span class="mono">${short(r.record.base)} ${icon('arrow-right',12)} ${short(r.record.head)}</span>
    ${btn('all-files:'+index,'完整 diff'+icon('expand',14),'text-link')}</div>
    ${patches.length>1?`<div class="patch-tabs">${patches.map((p,i)=>btn('patch-tab:'+i,esc(p.name||filename(p.path)),B.patch===i?'on':'','','aria-pressed="'+(B.patch===i)+'"')).join('')}</div>`:''}
    <div class="patch-paper"><div class="patch-file">${icon('file-code-2',15)}<code>${esc(file.path)}</code></div>${compactPatch(file,patch.find)}</div></section>`;
}
function reviewInsight(v){
  const {r,p,d,n,edit,c}=v;
  if(p.categories.includes('scenario')&&r.record.base===r.record.head&&!r.record.files.length)return scenarioInsight(v);
  if(r.local)return localReviewInsight(v);
  const related=relatedAudits(r);
  const position='第 '+(d.to||d.from)+' 步'+(!d.after?' · 修改前':'');
  const extra=d.changed?`<div class="review-bottom">
    <h3>验证范围</h3><p>${esc(r.check)}</p>
    ${btn('dialog:proof:'+r.id,icon(evidenceIcon(r),15)+'查看'+r.evidence+'证据'+icon('arrow-right',14),'text-link')}
    ${related.length?'<div class="section-cut"><h3>关联记录</h3>'+related.map(link=>btn('audit:'+link.id,auditStamp(link)+'<span>'+link.title+'</span>'+icon('chevron-right',14),'audit-jump')).join('')+'</div>':''}
    ${r.uncovered.length?'<div class="unknown-scope">待确认 · '+r.uncovered.map(esc).join('、')+'</div>':''}
    ${c.steps.includes(d.id)?btn('chain:'+c.id+':'+d.id,icon('route',15)+'查看项目快照中的步骤和源码'+icon('arrow-right',14),'action-path'):''}</div>`:'';
  const absent=B.side!=='both'&&!d[B.side];
  const body=d.changed?`<p class="why-change">${esc(edit.reason||r.summary)}</p>
     ${behaviorCard(v)}${codeBlock(v)}${stepDrill(c,d.id)}${extra}`:
    `<p class="why-change">本次未标记这个步骤的变化。下方按项目快照展示上下文。</p>${nodeProperties(n)}
      ${sourceAnchor(n.file,n.line)}
      <div class="section-cut"><h3>定位本次变化</h3>${p.affected.map(id=>btn('focus-node:'+id,icon('locate-fixed',15)+businessSteps[id].label+icon('arrow-right',14),'audit-jump')).join('')}</div>`;
  return `<div class="insight-pad"><div class="insight-position">${btn('chain-back',icon('arrow-left',15)+'链路图','back-graph')}${c.title} ${icon('chevron-right',13)} ${position}<i class="grow"></i>
    ${d.changed?btn('dialog:proof:'+r.id,icon(evidenceIcon(r),14)+r.evidence,'proof-link'):tag('上下文')}</div>
    <div class="insight-title"><h2>${esc(n.label)}</h2>${d.changed?tag(changeKinds[d.kind],({add:'green',remove:'red',modify:'orange',policy:'blue'})[d.kind]||'neutral'):''}</div>
    ${absent?btn('audit-side:both',(B.side==='before'?'修改前':'修改后')+'没有此步骤 · 返回对照','action-path'):''}${body}</div>`;
}
function reviewPatchesDialog(id,index=0){
  const r=getAudit(id),files=r.record.files,file=files[index]||files[0];
  const list=files.map((f,i)=>btn('dialog-patch:'+i,icon(isTest(f.path)?'flask-conical':'file-code-2',15)+
    `<span>${esc(f.path)}<small>${esc(r.support[f.path]|| (r.uncovered.includes(f.path)?'待确认':'关联步骤'))}</small></span><span class="diff-count"><b>+${f.add}</b><em>−${f.delLines}</em></span>`,file===f?'on':'' )).join('');
  return modal('Git 差异 · '+auditNumber(r),`<div class="patch-browser"><div class="patch-menu">${list}</div><div class="patch-review">${file.patch?diffHtml(file.patch):'<p>只读取了路径，无差异内容。</p>'}</div></div>`,
    `<span class="mono">${short(r.record.base)} → ${short(r.record.head)}</span><i class="grow"></i>${file.patch?btn('copy-patch',icon('copy',15)+'复制补丁','button ghost'):''}
     ${r.local?btn('close','完成','button primary-button'):`<a href="${S.saleor.source}/commit/${r.record.head}" target="_blank" rel="noopener noreferrer" class="button primary-button">原始提交 ${icon('external-link',15)}</a>`}`,'wide patch-wide','file-diff');
}
