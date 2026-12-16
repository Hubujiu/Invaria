const traceRows=()=>DATA.cartModel.Snapshot.trace;
const activeFrame=()=>traceRows()[B.frame];
function raceFigure({c,d}){
  return `<div class="race-figure">
    <div class="scene-anchor">${icon('route',16)}<span>${c.title}</span>${icon('chevron-right',13)}<strong>第 ${d.from} 步 · ${d.before.label}</strong></div>
    <div id="trace-surface">${traceSurface()}</div>
  </div>`;
}
function traceSurface(){
  const trace=traceRows();
  const captions={read:'读取空车',create:'新建商品行',merge:'合并商品行'};
  const state=activeFrame();
  const avatar=client=>`<span class="avatar avatar-${client}">${client}</span>`;
  return `<div class="race-title"><span></span><span>${avatar('A')}请求 A <b>+2 件</b></span><span>${avatar('B')}请求 B <b>+2 件</b></span></div>
    <div class="race-sequence">${trace.slice(1).map(({action,client},i)=>{
      const k=i+1,mode=k===B.frame?'now':k>B.frame?'future':'past';
      const event=btn('trace-frame:'+k,icon(action==='read'?'eye':'lock',14)+captions[action],'race-event '+mode+(k===4?' conflict':''),'第 '+k+' 步 · 请求 '+client+' '+captions[action],'aria-pressed="'+(k===B.frame)+'"');
      return `<div class="race-row ${mode}"><span>${k}</span><div>${client==='A'?event:''}</div><div>${client==='B'?event:''}</div></div>`;
    }).join('')}</div>
    <div class="cart-outcome ${state.lines>1?'conflicted':''}" role="status">${icon('shopping-cart',17)}<span>购物车</span>
      <div>${state.lines?Array.from({length:state.lines},()=>'<span>'+icon('package',14)+'商品 × 2</span>').join(''):'空'}</div>
      <strong>${state.lines} 行 · ${state.units} 件</strong></div>
    <div class="trace-controls">
      ${ib('trace-frame:0','skip-back','回到初始状态','',16)}
      ${btn('trace-frame:'+Math.max(0,B.frame-1),icon('step-back',16),'icon-btn','上一步',!B.frame?'disabled':'')}
      ${btn('trace-play',icon(B.timer?'pause':B.frame===trace.length-1?'rotate-ccw':'play',15)+(B.timer?'暂停':B.frame===trace.length-1?'重放':'播放'),'button soft')}
      ${btn('trace-frame:'+Math.min(trace.length-1,B.frame+1),icon('step-forward',16),'icon-btn','下一步',B.frame===trace.length-1?'disabled':'')}
      <span>${B.frame} / ${trace.length-1}</span>
    </div>`;
}
function frameNote(){
  const state=activeFrame();
  const description=[
    '两个请求同时向同一个空购物车添加相同规格，各加两件。',
    '请求 A 读到空车，记住了“还没有这一行”。',
    '请求 B 也读到空车。两个请求都打算新建商品行。',
    '请求 A 取得锁，创建第一行并写入两件。请求 B 保留了早先的空车快照。',
    '请求 B 此时才拿到锁，仍沿用旧快照，再次创建一行。总件数正确，相同规格出现了两行。'
  ];
  return `<div class="frame-head">${B.frame===0?'初始状态':'第 '+B.frame+' 步 · 请求 '+state.client}${state.lines>1?tag('违反单行约束','red','circle-alert'):''}</div><p>${description[B.frame]}</p>`;
}
function scenarioInsight({r}){
  const first=DATA.cartModel.Snapshot,fix=DATA.cartModel.Rematch;
  return `<div class="insight-pad"><div class="insight-position">${btn('chain-back',icon('arrow-left',15)+'情景图','back-graph')}TLA+ / TLC <i class="grow"></i>${tag('仅新增情景','purple','activity')}</div>
    <h2>相同规格应合并为一行</h2>
    <div id="frame-note" aria-live="polite">${frameNote()}</div>
    <div class="outcomes"><div>${icon('target',17)}<span>预期结果</span><strong>1 行 × 4 件</strong></div>
      <div>${icon('circle-alert',17)}<span>反例终态</span><strong>2 行 × 2 件</strong></div></div>
    <div class="section-cut"><h3>模型检查</h3><div class="model-line"><span>只使用旧快照</span><small>${first.distinct} 个状态</small>${tag('发现反例','red')}</div>
      <div class="model-line"><span>锁内重新匹配</span><small>${fix.distinct} 个状态</small>${tag('未见反例','blue')}</div>
      <p class="scope-copy">只检查两个请求的有限模型。锁内重新匹配是另一个模型配置，实际修复有独立的提交和验证记录。</p>
      ${btn('dialog:proof:'+r.id,'模型、日志与边界'+icon('arrow-right',14),'text-link')}</div>
      ${relatedAudits(r).map(z=>btn('audit:'+z.id,icon('git-pull-request',16)+'查看修复 '+auditNumber(z)+' · '+z.title+icon('arrow-right',14),'action-path')).join('')}
    </div>`;
}
function stopTrace(){
  if(B.timer)clearInterval(B.timer);
  B.timer=null;
}
function setTraceFrame(n){
  const holder=$('#trace-surface');
  if(!holder){stopTrace();return;}
  const action=document.activeElement?.dataset?.act;
  B.frame=Math.max(0,Math.min(traceRows().length-1,n));
  if(B.frame===traceRows().length-1)stopTrace();
  holder.innerHTML=traceSurface();$('#frame-note').innerHTML=frameNote();
  if(S.keyboard&&action)$$('[data-act]',holder).find(b=>b.dataset.act===action)?.focus({preventScroll:true});
}
function playTrace(){
  if(B.timer){stopTrace();setTraceFrame(B.frame);return;}
  B.timer=setInterval(()=>setTraceFrame(B.frame+1),1500);
  setTraceFrame(B.frame===traceRows().length-1?0:B.frame);
}
async function runCartModel(config){
  if(B.checking||!live)return;
  B.checking=config;renderDialog();
  try{
    const data=await api('cart-model',config),known=DATA.cartModel[config];
    if(JSON.stringify(data.inputs)!==JSON.stringify(known.inputs)||data.jar!==known.jar||data.status!==known.status||
       data.distinct!==known.distinct||JSON.stringify(data.trace)!==JSON.stringify(known.trace))
      throw new Error('结果与所附模型记录不一致，请先核对输入与日志。');
    DATA.cartModel[config]=data;
    toast(config==='Snapshot'?'TLC 已复现重复行':'TLC 在当前模型范围内未发现反例');
  }catch(e){toast(e.message,'circle-alert');}
  finally{B.checking=null;if(S.dialog?.type==='proof')renderDialog();}
}
function cartEvidence(){
  const source=DATA.cartModel.Snapshot.sources['CartLines.tla'];
  return `<div class="proof-models">${['Snapshot','Rematch'].map(k=>{
    const t=DATA.cartModel[k],fail=t.status==='fail';
    return `<div class="proof-model"><div class="evidence-line"><strong>${k==='Snapshot'?'只使用旧快照':'锁内重新匹配'}</strong>${tag(fail?'发现反例':'未见反例',fail?'red':'blue')}
      ${live?btn('proof-run:'+k,icon(B.checking===k?'loader-circle':'play',14,B.checking===k?'spinning':'')+'重新运行','text-link','重跑 '+k,B.checking?'disabled':''):''}</div>
      <p>检查了 ${t.distinct} 个不同状态 · ${when(t.at)}</p>
      ${rawDetails(t.log,'原始 TLC 输出 · '+k)}${rawDetails(t.sources[k+'.cfg'],k+'.cfg')}</div>`;
  }).join('')}</div>
  ${rawDetails(source,'CartLines.tla · 模型源码')}
  <p class="scope-copy">TLC 1.7.4 · ${live?'重新运行需要 Java 和固定版本的 tla2tools.jar。':'离线版展示保存的日志和轨迹。'}实际分支的验证范围见对应提交。</p>`;
}
function proofDialog(id){
  const r=getAudit(id),record=r.record;
  const tests=record.files.filter(f=>isTest(f.path)||r.support[f.path]==='规则正反样本');
  const model=r.atParent||Object.values(r.edits).some(e=>e.probe==='cart');
  const sql=record.head===DATA.saleorCase.commit;
  const version=record.head===record.base?'分析版本 '+short(record.head):short(record.base)+' → '+short(record.head);
  return modal('证据与范围 · '+auditNumber(r),`<div class="proof-detail">
    <div class="evidence-line"><h2>${r.title}</h2>${tag(r.evidence,'blue',evidenceIcon(r))}</div>
    <div class="proof-sha">${icon('git-commit-horizontal',16)}<span class="mono">${version}</span>${record.date?' · '+record.date.slice(0,10):''}
    <a href="${S.saleor.source}/commit/${record.head}" target="_blank" rel="noopener noreferrer">固定版本 ${icon('external-link',13)}</a></div>
    <h3>依据</h3><p>${r.check}</p>
    ${record.probe?rawDetails(record.probe,'前后版本 · 隔离执行记录'):''}
    ${sql?`<div class="proof-actions">${btn('dialog:saleorEvidence',icon('database',15)+'SQL 和测试来源','button ghost')}${btn('saleor-mode:change','打开库存矩阵'+icon('arrow-right',14),'button ghost')}</div>`:''}
    <h3>适用边界</h3><p>${r.boundary}</p>
    ${model?'<h3>有限状态模型</h3>'+cartEvidence():''}
    ${tests.length?'<h3>随提交变更的用例</h3><p>用例清单来自 Git，执行范围以上方证据为准。</p>'+tests.map(f=>btn('all-files:'+record.files.indexOf(f),icon('file-check-2',15)+esc(filename(f.path))+icon('chevron-right',14),'proof-test')).join(''):''}
    ${record.files.length?rawDetails({title:record.title,parent:record.base,commit:record.head,files:record.files.map(f=>f.path)},'提交与文件清单'):''}
    </div>`,(r.record.pr?btn('import-git:'+r.id,'仅按补丁定位','text-link'):'')+btn('audit-export:'+r.id,icon('download',15)+'导出审查记录','button ghost')+'<i class="grow"></i>'+btn('audit:'+r.id,'打开对应链路'+icon('arrow-right',14),'button primary-button'),'medium','shield-check');
}
function legendDialog(){
  const entries=[
    ['before','−','修改前','红色虚线保留原路径。被删除的节点只在这里出现。'],
    ['after','+','修改后','绿色实线表示新路径，新增步骤只在这里出现。绿色表示版本，不表示验证通过。'],
    ['inside','~','内部变化','位置保留，输入、条件、输出、写入或异常处理变了。选择黄色步骤对照细节。'],
    ['scene','◇','新增情景','代码版本相同，新增了风险证据。用时序或状态图解释触发条件。'],
    ['policy','≡','规则变化','单独审查约束、扫描范围和预期结果。审查通过与代码验证分开记录。'],
    ['unknown','?','待确认','缺少节点归属、分支证据或对应实现时保留待确认项。']
  ];
  return modal('图例与判定规则',`<div class="legend-list">${entries.map(([tone,s,title,sub])=>`<div><span class="legend-${tone}">${s}</span><div><strong>${title}</strong><p>${sub}</p></div></div>`).join('')}</div>
    <div class="scope-copy">同一业务步骤按稳定标识对齐。移动与替换会保留两侧位置，共用节点会列出相关链路。没有实际运行的路径只作为源码说明。</div>`,
    btn('close','知道了','button primary-button'),'medium','layers');
}
function proofPage(){
  const groups=[
    ['实测与隔离执行','terminal','仅对运行过的输入和环境给出结论。',r=>r.record.probe||r.record.head===DATA.saleorCase.commit],
    ['模型反例','activity','从交错顺序解释故障，模型检查不覆盖生产实现。',r=>!!r.atParent],
    ['静态检查规则','shield-check','规则定义、样本与扫描配置独立审查。',r=>r.categories.includes('policy')],
    ['源码对照与推演','file-diff','可定位到源码和改动，完整运行结果仍待验证。',r=>r.evidence.startsWith('源码')]
  ];
  return pageFrame(heading('规则与证据','把业务约束与验证范围放在一起，区分实际运行、模型检查和源码分析。',btn('dialog:legend',icon('layers',16)+'图例与规则','button ghost'))+
    `<div class="proof-groups">${groups.map(([title,i,summary,filter])=>`<section class="panel-paper proof-group">
        <div>${tile(i,'purple',19)}<div><h2>${title}</h2><p>${summary}</p></div></div>
        ${auditCases.filter(filter).map(r=>`<div class="proof-row">${btn('audit:'+r.id,'<span>'+auditNumber(r)+'</span><strong>'+r.title+'</strong>','proof-title')}
          ${btn('dialog:proof:'+r.id,r.evidence+icon('chevron-right',15),'text-link')}</div>`).join('')}</section>`).join('')}</div>
    <div class="pg-foot">${icon('info',14)}这里只展示关联记录。Saleor 快照未接入远程合并流程。</div>`);
}
