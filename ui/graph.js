function graphToolbar() {
  const scenario = scenarios[S.scenario];
  return `<div class="graph-toolbar">
    ${btn('pop:scenario',icon(scenario.i,16)+'<span>'+scenario.title+'</span>'+icon('chevron-down',14),'graph-dropdown','切换业务场景')}
    <div class="segmented">
      ${btn('mode:actual',validReport()?'实际结果':(S.previous?'上次结果':'待验证'),S.expected?'':'selected','','aria-pressed="'+!S.expected+'"')}
      ${btn('mode:expected','预期行为',S.expected?'selected':'','','aria-pressed="'+S.expected+'"')}
    </div>
  </div>`;
}
function graphTools() {
  return `<div class="graph-tools">
    <div class="zoom-group">
      ${ib('zoom:minus','minus','缩小','',15)}
      ${btn('zoom:reset',Math.round(S.zoom*100)+'%','zoom-value','恢复默认缩放')}
      ${ib('zoom:plus','plus','放大','',15)}
      <i></i>${ib('zoom:fit','scan','适应画布','',16)}
    </div>
    ${ib('fullscreen',S.fullscreen?'minimize':'maximize',S.fullscreen?'退出全屏':'全屏查看','full-trigger',17)}
  </div>`;
}
function graphNode(x,y,w,h,o) {
  const selected = !S.hidden && (S.detail === o.action || S.detail === o.selected);
  const delta=o.action.startsWith('cap:')?orbitDelta(o.action.split(':')[1]):null;
  const flag=delta?(delta.policy?'规则变化':S.rev==='work'?'文件变化':'内部变化'):'';
  const iconLabel = o.customIcon || tile(o.i,o.c,o.big ? 25 : 21);
  return `<button type="button" class="g-node ${delta?'orbit-change':''} ${o.kind||''} ${selected?'is-selected':''}" style="left:${x-w/2}px;top:${y}px;width:${w}px;height:${h}px" data-act="${o.action}" aria-label="${esc(o.title+(flag?'，'+flag:'')+'，'+o.desc.replaceAll(/<[^>]+>/g,''))}">
    ${iconLabel}
    <span class="node-copy"><span class="node-title">${o.title}${o.badge||''}</span><span class="node-sub">${o.desc}</span></span>
    ${o.tail||''}${flag?'<span class="orbit-flag">'+flag+'</span>':''}
  </button>`;
}
function connector(path,c='gray',end=true,dash=false) {
  return `<path class="wire ${c} ${dash?'dashed':''}" d="${path}" ${end?'marker-end="url(#arrow-'+c+')"':''}/>`;
}
function port(x,y,c='gray',r=3.6) {return `<circle class="port ${c}" cx="${x}" cy="${y}" r="${r}"/>`;}
function wires(w,h,html) {
  const markers=['gray','purple','red','green','orange','blue'].map(c=>
    `<marker id="arrow-${c}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path class="arrowhead ${c}" d="M0,0 L10,5 L0,10 z"/></marker>`).join('');
  return `<svg class="wires" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><defs>${markers}</defs>${html}</svg>`;
}
function wireLabel(x,y,text,c='gray') {
  return `<span class="edge-label ${c}" style="left:${x}px;top:${y}px">${text}</span>`;
}
function diagram(w,h,content,extra = '') {
  return `<div class="diagram-space ${extra}"><div class="diagram" data-w="${w}" data-h="${h}" style="width:${w}px;height:${h}px;">${content}</div></div>`;
}
function syncGraphSize() {
  const graph=$('.diagram');
  if(!graph) return;
  const area=graph.parentElement;
  const fit = Math.min((area.clientWidth-12)/+graph.dataset.w,(area.clientHeight-6)/+graph.dataset.h);
  const factor = Math.min(1.15,fit) * S.zoom;
  graph.style.setProperty('--clarity',String(Math.min(1.17, Math.max(1, 1 / fit))));
  graph.style.transform=`translate(-50%,-50%) translate(${S.pan.x}px,${S.pan.y}px) scale(${Math.max(0.32,factor)})`;
  $('.zoom-value').textContent=Math.round(S.zoom*100)+'%';
}
function resetScale() { S.pan={x:0,y:0}; S.zoom=1; }
function shownReport() { return validReport() || S.previous?.report || null; }
function stockNode(x,y,info = {}) {
  return graphNode(x,y,262,86,{
    title:'系统预占库存', desc:'可用库存 <b>'+info.from+'</b> '+icon('arrow-right',14)+' <b>'+info.to+'</b> 件',
    i:'package',big:true,c:'purple',
    action:'cap:reserve',kind:'focus-node'
  });
}
function requestNode(x,y,name,sub,width=198) {
  return graphNode(x,y,width,74,{i:'receipt-text',c:'blue',title:'订单 '+name,desc:sub||'申请预占 <b>1</b> 件',action:'order:'+name});
}
function outcome(run) {
  const {held,balance,confirmed}=run.trace.at(-1);
  if(held>run.stock||confirmed>run.stock) return '超卖';
  if(held!==run.stock-balance||held!==confirmed) return '账实不符';
  if(confirmed!==1) return '放行数异常';
  return '';
}
function concurrentDiagram() {
  const expected=S.expected;
  const report=shownReport();
  const run=report?.runs.find(r=>r.sequence==='ABAB');
  const end=run?.trace.at(-1);
  const issue=!expected&&run?outcome(run):'';
  const bad=!!issue;
  const paymentLeak=!expected&&end?.status==='out_of_stock'&&end.payment==='ready';
  const aGranted=expected||run?.trace[2]?.status==='pending';
  const bGranted=!expected && end?.status==='pending';
  const bColor=bad||paymentLeak?'red':bGranted?'green':'gray';
  const showBad=issue==='超卖' && !!bGranted;
  const small=innerWidth<=520;
  const w=small?374:580,h=472,x1=small?91:132,x2=w-x1,cx=w/2;
  const l=cx-41,r=cx+41;
  const width=small?171:210;
  const outcomeBad=small?'应提示库存不足':'本应因库存不足被拒绝';
  const extra=issue==='超卖'?'<strong>超卖 '+(Math.max(end.held,end.confirmed)-run.stock)+' 件</strong><i></i>库存 '+run.stock+' 件，成功预占 '+esc(end.held)+' 件':
    issue?issue+' · 放行 '+esc(end.confirmed)+' 笔，凭证 '+esc(end.held)+' 件':
    paymentLeak?'订单 B 缺货，支付却已开放':(expected?'预期结果 · ':'')+'仅 1 笔订单预占成功';
  const content=wires(w,h,
    connector(`M${x1} 74 V94 q0 17 17 17 H${l-17} q17 0 17 17 V147`)+
    connector(`M${x2} 74 V94 q0 17 -17 17 H${r+17} q-17 0 -17 17 V147`)+
    port(x1,74)+port(x2,74)+
    connector(`M${l} 234 V247 q0 17 -17 17 H${x1+17} q-17 0 -17 17 V322`,aGranted?'green':'gray')+
    connector(`M${r} 234 V247 q0 17 17 17 H${x2-17} q17 0 17 17 V322`,bColor,true,showBad)+
    port(l,234,aGranted?'green':'gray')+port(r,234,bColor)+
    connector(`M${x1} 396 V407 q0 17 17 17 H${cx-14} q14 0 14 14`,bad?'red':'gray',false,true)+
    connector(`M${x2} 396 V407 q0 17 -17 17 H${cx+14} q-14 0 -14 14`,bad?'red':'gray',false,true)
  )+requestNode(x1,0,'A',null,small?171:198)+requestNode(x2,0,'B',null,small?171:198)+
    stockNode(cx,148,{from:1,to:expected?0:esc(end?.balance??'?')})+
    wireLabel(x1,292,aGranted?'预占成功':'库存不足',aGranted?'green':'gray')+
    wireLabel(x2,292,bGranted?'预占成功':'库存不足',bColor)+
    graphNode(x1,323,width,74,{title:'订单 A '+(aGranted?'待支付':'被拒绝'),desc:aGranted?'成功锁定 <b>1</b> 件':'未锁定商品',i:aGranted?'circle-check':'circle-minus',c:aGranted?'green':'neutral',action:'order:A',kind:'outcome'})+
    graphNode(x2,323,width,74,{title:'订单 B '+(bGranted?'待支付':'被拒绝'),desc:paymentLeak?'缺货仍可付款':(showBad||paymentLeak)?outcomeBad:bGranted?'成功锁定 <b>1</b> 件':small?'未扣库存，拒付':'未扣库存，禁止支付',i:(showBad||paymentLeak)?'circle-x':bGranted?'circle-check':'ban',c:(showBad||paymentLeak)?'red':bGranted?'green':'neutral',action:'order:B',kind:'outcome '+((showBad||paymentLeak)?'error-node':'')})+
    btn(bad?'rule:INV-01':paymentLeak?'rule:ORD-01':'cap:reserve',icon(bad||paymentLeak?'triangle-alert':'check-check',16)+
      extra+icon('chevron-right',14),'graph-conclusion '+(bad||paymentLeak?'red':'green'));
  return diagram(w,h,content,small?'mobile-diagram':'race-diagram');
}
function scenarioRows() {
  const report=shownReport();
  const cases=report?.results.find(r=>r.test==='payment')?.cases;
  const state=report?.results.find(r=>r.test==='cancellation');
  const normal=S.scenario==='normal', empty=S.scenario==='empty';
  const row=cases?.find(c=>c.stock===(normal?2:0)&&c.qty===1);
  const success=S.expected?normal:row?.order?.status==='pending';
  const payment=S.expected?normal:row?.order?.payment==='ready';
  const retry=report?.retry?.trace.at(-1);
  const retryOk=report?.results.find(r=>r.test==='idempotency')?.status==='pass';
  if(!S.expected&&((normal||empty)&&!row||S.scenario==='cancel'&&!state?.balances||S.scenario==='retry'&&!retry))return [];
  if(normal||empty) return [
    ['receipt-text','blue','客户提交订单','请求 1 件商品，当前库存 '+(normal?'2':'0')+' 件','cap:checkout'],
    ['package','purple',success?'库存服务接受预占':'库存服务拒绝预占',success?'锁定 1 件，剩余 '+(S.expected?1:esc(row?.balance))+' 件':normal?'有库存却未获预占':'库存不足，未扣减商品','cap:reserve'],
    ['shopping-bag',success?'blue':'orange',success?'订单进入待支付':'订单标记为缺货',success?'已持有预占凭证':'未获得有效预占凭证','cap:checkout'],
    [payment?'credit-card':'ban',payment===normal?'green':'red',payment?'支付服务允许付款':'支付服务阻止付款',payment===normal?'符合订单的预期结果':'预期应'+(normal?'开放':'阻止')+'支付','cap:authorize']
  ];
  if(S.scenario==='retry') return [
    ['receipt-text','blue','客户提交订单 A','请求 1 件商品，当前库存 2 件','cap:checkout'],
    ['rotate-ccw','purple','客户端再次发送订单 A','订单编号和内容相同','cap:reserve'],
    ['package','purple','库存服务检查已有凭证','同一请求共生成 '+(S.expected?1:report?.retry.receipts.length)+' 张凭证','cap:reserve'],
    ['database',S.expected||retryOk?'green':'red','最终锁定 '+(S.expected?1:esc(retry?.held))+' 件','库存剩余 '+(S.expected?1:esc(retry?.balance))+' 件，'+(S.expected||retryOk?'两个请求共享结果':'重试检查失败'),'rule:INV-03']
  ];
  return [
    ['package','purple','订单 A 申请预占 1 件','操作后余额 '+(S.expected?0:esc(state?.balances?.[0]))+' 件','cap:reserve'],
    ['undo-2','blue','客户取消订单 A','取消后余额 '+(S.expected?1:esc(state?.balances?.[1]))+' 件','cap:cancel'],
    ['rotate-ccw','blue','客户再次取消同一订单',S.expected||!state?.second?'本次没有再次释放':'重复释放了同一张凭证','cap:release'],
    ['package-check',S.expected||state?.status==='pass'?'green':'red','最终可用 '+(S.expected?1:esc(state?.balances?.[2]))+' 件',S.expected||state?.status==='pass'?'重复取消不会重复归还库存':'取消后库存或订单状态异常','rule:ORD-02']
  ];
}
function linearDiagram() {
  const rows=scenarioRows();
  if(!rows.length)return emptyPanel('circle-alert','此场景未产生完整数据','请查看原始运行记录，修复异常后重新验证。','dialog:run','查看记录');
  let paths='',nodes='';
  rows.forEach(([i,c,title,desc,action],j)=>{
    if(j<3) paths+=connector(`M226 ${j*126+78} v47`,'gray')+port(226,j*126+78);
    nodes+=graphNode(226,j*126,318,78,{i,c,title,desc,action,kind:c==='red'?'error-node':j===1?'focus-node':''});
  });
  return diagram(452,456,wires(452,456,paths)+nodes,'linear-diagram');
}
function flowView() {
  const old=!validReport()&&!S.expected&&S.previous;
  return `<div class="canvas" id="canvas">${graphToolbar()}
    ${old?'<div class="old-notice">'+icon('clock-3',14)+'上次结果 · '+versionOf(old.report)+'，当前版本待验证</div>':''}
    ${!shownReport()&&!S.expected?emptyPanel('flask-conical','当前版本尚未验证','运行验证后显示实际行为。','verify','运行验证'):S.scenario==='race'?concurrentDiagram():linearDiagram()}
    ${graphTools()}
  </div>`;
}
function impactView() {
  const affected=affectedModuleKeys();
  const context=!!affected.length&&!affected.includes('inventory');
  const nodes=[
    ['inventory','库存服务决定是否预占',context?'上游背景 · 未直接受影响':'写入库存和凭证','reserve'],
    ['orders','订单服务确认订单','根据预占结果更新状态','checkout'],
    ['payments','支付服务判断能否付款',getResult('ORD-01')?.status==='fail'?'订单与支付检查失败，需复核':'核对订单状态和支付准入','authorize']
  ];
  const seeds=nodes.map(([m,t,d,k],i)=>graphNode(258,i*166,326,82,{
    i:modules[m].i,c:modules[m].c,title:t,desc:d,action:'cap:'+k,
    kind:changedPath(pathFor(capabilities[k][2]))?'focus-node':'',
  })).join('');
  const other=btn('dialog:impact',icon('list-tree',16)+'展开依赖与对应规则'+icon('chevron-right',15),'impact-more');
  return `<div class="canvas" id="canvas">
    <div class="graph-toolbar"><span class="canvas-caption">${icon('route',16)}${current().changed.length?'变更影响路径':'业务依赖路径'}</span>${btn('go:map','完整地图'+icon('arrow-up-right',14),'text-link')}</div>
    ${diagram(516,466,wires(516,466,connector('M258 82 V165',context?'gray':'purple')+connector('M258 248 V331','purple')+port(258,82)+port(258,248,'purple'))+seeds+wireLabel(258,123,'预占结果决定订单状态','purple')+wireLabel(258,289,'订单状态决定支付权限','purple')+other)}
    ${graphTools()}
  </div>`;
}
function taskList() {
  const manual = S.taskStates[current().fingerprint] || {};
  const policy = policyChanged();
  const valid = validReport();
  const list = [
    {id:'spec',title:'确认业务规则',desc:'审阅预占和支付条件',done:!policy,depends:[],kind:'spec',cap:'reserve'},
    {id:'change',title:'修改业务代码',desc:current().changed.length+' 个文件有变更',done:current().changed.length>0 || S.rev==='base',depends:['spec'],kind:'source',cap:'reserve'},
    {id:'tests',title:'绑定回归测试',desc:rules.length+' 条规则关联检查器',done:!policy,depends:['spec'],kind:'tests',cap:'checkout'},
    {id:'verify',title:'运行实现验证',warning:valid&&!valid.ok,desc:valid?'已执行 · '+passed()+' / '+rules.length+' 条通过':'尚无当前结果',done:!!valid,depends:['change','tests'],kind:'run',cap:'reserve'},
    {id:'review',title:'人工复核影响',desc:manual.review?'已记录人工复核':'核对失败分支与支付准入',done:!!manual.review,depends:['verify'],kind:'review',cap:'authorize'}
  ];
  for(const item of list) item.locked=item.depends.some(d=>!list.find(t=>t.id===d)?.done);
  return list;
}
function tasksView() {
  const tasks=taskList();
  const lines=connector('M267 68 V88 Q267 101 254 101 H148 Q135 101 135 114 V135')+
    connector('M267 68 V88 Q267 101 280 101 H386 Q399 101 399 114 V135')+
    connector('M135 204 V220 Q135 236 151 236 H251 Q267 236 267 252 V271')+
    connector('M399 204 V220 Q399 236 383 236 H283 Q267 236 267 252 V271')+
    connector('M267 340 V407');
  const cards=tasks.map((t,i)=>graphNode([267,135,399,267,267][i],[0,136,136,272,408][i],236,68,{
    title:t.title,desc:t.desc,i:t.warning?'circle-alert':t.done?'circle-check':t.locked?'lock':'clock-3',c:t.warning?'orange':t.done?'green':t.locked?'neutral':'orange',action:'task:'+t.id,kind:'task-node'
  })).join('');
  return `<div class="canvas" id="canvas"><div class="graph-toolbar"><span class="canvas-caption">${icon('git-fork',16)}箭头表示前置任务</span>
    ${tag(tasks.filter(t=>t.done).length+' / '+tasks.length+' 已完成','purple','list-checks')}</div>
    ${diagram(534,476,wires(534,476,lines)+cards)}${graphTools()}</div>`;
}
let replayTimer;
function stopReplay(close=true) {
  clearInterval(replayTimer);
  if(S.replay) S.replay.playing=false;
  if(close) S.replay=null;
}
function startReplay(index) {
  const report=validReport();
  if(!report?.runs?.length) return toast('请先为当前版本运行验证','info');
  const i=index??Math.max(0,report.runs.findIndex(r=>r.sequence==='ABAB'));
  stopReplay();
  S.replay={ index:i,step:0,playing:false };
  S.scenario='race'; S.expected=false; S.tab='flow'; S.mobilePanel=false;
  S.detail=''; S.activeRule='INV-01'; S.hidden=false;
  render();
  playReplay();
}
function updateReplay() {
  const old=$('.replay-view');
  if(old) old.outerHTML=replayView();
}
function playReplay() {
  if(!S.replay) return;
  if(S.replay.playing) { stopReplay(false);updateReplay();return; }
  if(S.replay.step===4) S.replay.step=0;
  S.replay.playing=true;
  replayTimer=setInterval(()=>{
    if(!S.replay || S.dialog) {stopReplay(false);updateReplay();return;}
    S.replay.step=Math.min(4,S.replay.step+1);
    if(S.replay.step===4) stopReplay(false);
    updateReplay();
  },1250);
  updateReplay();
}
function setStep(i) {
  if(!S.replay) return;
  stopReplay(false);
  S.replay.step=Math.max(0,Math.min(4,i));
  updateReplay();
}
function labelStep(t) {
  if(t.op==='read') return '读取库存 '+t.seen+' 件';
  return t.status==='pending'?'写回 '+t.balance+'，预占成功':'库存不足，预占失败';
}
function replayView() {
  const {index,step,playing}=S.replay;
  const run=validReport().runs[index];
  const current=run.trace[step-1] || {balance:run.stock,held:0};
  const over=current.held>run.stock;
  const issue=step===4?outcome(run):'';
  const text=step===0?'初始库存只有 1 件，两个订单各申请 1 件。':
    issue?issue+' · 当前余额 '+esc(current.balance)+' 件，预占 '+esc(current.held)+' 件，已放行 '+esc(current.confirmed)+' 笔。':
    current.op==='read'?('订单 '+current.client+' 读到 '+current.seen+' 件可用库存。'+(step===2?'两笔请求现在持有同一份快照。':'')):
    current.status!=='pending'?'订单 '+current.client+' 未获得库存，'+(current.payment==='ready'?'支付却已开放。':'支付被拒绝。'):'订单 '+current.client+' 锁定 1 件，剩余可用库存为 '+current.balance+'。';
  const rows=run.trace.map((t,i)=>{
    const bad=t.held>run.stock;
    const block=`<div class="step-event ${bad?'bad':''}">${icon(t.op==='read'?'eye':bad?'triangle-alert':'database',16)}${labelStep(t)}</div>`;
    return btn('step:'+(i+1),`<span class="step-num">0${i+1}</span><div>${t.client==='A'?block:''}</div><div>${t.client==='B'?block:''}</div>`,
      'lane '+(i+1===step?'selected':'')+(i>=step?' future':'')+(bad?' bad':''));
  }).join('');
  return `<section class="replay-view">
    <div class="replay-head">${btn('replay-close',icon('arrow-left',16)+'返回流程','text-link gray-text')}<span class="grow"></span>
      ${btn('pop:sequence',icon('git-fork',15)+run.sequence.split('').join(' ')+icon('chevron-down',14),'graph-dropdown','选择调度顺序')}
    </div>
    <div class="replay-main">
      <h2>${outcome(run)?outcome(run)+'反例回放':'请求顺序回放'}</h2>
      <div class="counters">
        <div>初始库存 <b>1</b> 件</div><div>当前余额 <b>${current.balance}</b> 件</div>
        <div class="${over?'bad':''}">成功预占 <b>${current.held}</b> 件</div>
      </div>
      <div class="lanes">
        <div class="lane-head"><span>步骤</span><strong>${icon('receipt-text',17)}订单 A</strong><strong>${icon('receipt-text',17)}订单 B</strong></div>
        ${rows}
      </div>
      <div class="step-description ${over?'bad':''}" aria-live="polite">${icon(over?'triangle-alert':'info',17)}<span>${text}</span></div>
      <div class="player">
        ${ib('prev-step','step-back','上一步')}
        ${ib('play',playing?'pause':step===4?'rotate-ccw':'play',playing?'暂停':step===4?'重新播放':'播放','play-button',18)}
        ${ib('next-step','step-forward','下一步')}
        <input type="range" min="0" max="4" value="${step}" id="scrub" aria-label="当前步骤">
        <span>${step} / 4</span>
      </div>
      <div class="replay-note">${icon('database',14)}${esc(validReport().engine)} · 逻辑步骤，非实际耗时</div>
    </div>
  </section>`;
}
