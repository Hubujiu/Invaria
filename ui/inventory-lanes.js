// The event payloads are pinned measurements. Projection onto a nearby business
// vertex is a reading aid. In particular B's probes are not Saleor service calls.
const stockProjections={
  race:{name:'预检后变更',start:1,vertices:['precheck','readyOrder','short','handleShort','stockError']},
  stock:{name:'持锁冲突',start:2,vertices:['readyOrder','allocate','writeAllocation','writeAllocation','orderResult']},
  'payment-race':{name:'支付后缺货',start:2},
  rollback:{name:'异常回滚',start:2,vertices:['writeAllocation','writeAllocation','writeAllocation','writeAllocation']}
};
function stockTraceSchedule(id){
  if(!Object.hasOwn(stockProjections,id))id='race';
  const projection=stockProjections[id];
  if(id==='payment-race'){
    const proof=DATA.branchProof.cases.find(p=>p.id===id);
    const events={
      precheckPassed:['precheck','预检通过','需要 '+proof.requested+' 件，预检余量 '+proof.precheck.available+' 件'],
      gateway:['payPhase','模拟网关返回成功','准备和支付各自提交'],
      competitorCommitted:['readyOrder','加锁前改写并提交','实物库存由 '+proof.before.quantity+' 降至 '+proof.after.quantity],
      lockStock:['allocate','取得库存行锁','锁内可用 '+proof.allocation.available+' 件。第二个连接试锁返回 '+proof.allocation.lockState],
      allocationFailed:['short','分配不足','试分 '+proof.allocation.candidateQuantity+' 件，未写入分配记录'],
      refundOrVoidRequested:['handleShort','请求退款或撤销','调用模拟入口，未操作真实资金'],
      response:['stockError','接口拒绝订单',proof.response.errors[0].code+'，仍有 '+proof.after.reservationQuantity+' 件临时预留']
    };
    const rows=proof.trace.flatMap((k,i)=>events[k]?[{time:i+1,actor:k==='competitorCommitted'?'B':'A',
      vertex:events[k][0],action:events[k][1],observed:events[k][2]}]:[]);
    return {id,projection,rows,proof,payment:true,scope:DATA.branchProof.scope};
  }
  const proof=DATA.lockProof.cases.find(p=>p.id===id);
  const rows=proof.steps.map((s,i)=>({...s,time:i+1,vertex:projection.vertices[i]}));
  return {id,projection,rows,proof,payment:false,scope:DATA.lockProof.scope};
}
function selectStockTrace(c,id,frame){
  const {rows,projection,payment,id:valid}=stockTraceSchedule(id);
  const i=/^\d+$/.test(frame)&&rows[+frame]?+frame:projection.start;
  lens.tab='race';lens.stockTrace=valid;lens.stockFrame=i;
  lens.path=payment?'payment':'transaction';
  lens.group='';lens.lock=-1;lens.evidence=false;
  selectBranch(c,rows[i].vertex);
  setEntityFocus('Stock','methods','allocate');
}
async function openStockTrace(id='race',frame){
  if(!S.saleor)await unpackIndex();
  const same=isSaleor()&&S.saleorMode==='chain'&&B.chain==='checkout'&&lens.tab==='race';
  if(same&&!S.dialog){
    const pane=$('.node-insight'),left=$('.match-body'),was=lens.stockTrace;
    const position=pane?.scrollTop||0,x=left?.scrollTop||0;
    selectStockTrace(getChain('checkout'),id,frame);
    render();
    if($('.match-body'))$('.match-body').scrollTop=x;
    if(was===id&&$('.node-insight'))$('.node-insight').scrollTop=position;
    syncUrl(was===id?'replace':'push');
    focusCatalog();
    if(S.keyboard)$('.st-lane.current')?.focus({preventScroll:true});
    return;
  }
  goCatalog('chain','checkout','allocate','race~'+id+'~'+(frame??''));
  focusCatalog(true);
}
function stockTraceEntry(c,id){
  if(c.id!=='checkout'||!['allocate','short','precheck','readyOrder','stockError','handleShort','writeAllocation','payPhase','earlyShort'].includes(id))return '';
  const sample=id==='writeAllocation'?'stock':lens.path==='payment'?'payment-race':'race';
  return btn('lc-stock-trace:'+sample,icon('activity',16)+'<span><b>并发时序</b><small>库存预检、行锁与回滚 · 两个连接的实测</small></span>'+icon('chevron-right',14),'d-line st-entry');
}
function stockTracePanel(c){
  const {rows,proof,payment,id,scope}=stockTraceSchedule(lens.stockTrace);
  const i=lens.stockFrame,point=rows[i];
  const choices=Object.entries(stockProjections).map(([key,p])=>[key,p.name]);
  const op=DATA.stockOperations.allocate;
  const target=op.refs.find(r=>r.match.includes('select_for_update')&&r.file.endsWith('lock_objects.py'));
  const anchor=op.refs.find(r=>r.match==='F("quantity_allocated")');
  const toSource=(ref,label)=>btn('show-sfile:'+S.saleor.keys.get(ref.file)+':'+ref.line,
    icon('code-xml',13)+esc(label)+' · L'+ref.line,'lr-chip',ref.file+' · '+ref.label);
  const event=(r,actor)=>r.actor===actor?`<span><b>${esc(r.action)}</b><small>${esc(r.observed)}</small></span>`:'<span aria-hidden="true"></span>';
  const context=payment?'GraphQL 请求 · '+rows.length+' / '+proof.trace.length+' 项关键事件':proof.paths.length>1?'服务调用 · 两条支付路径均观测到':'服务调用 · 交易记录路径';
  const explanation=id==='race'?'加锁前余额可能变化。仓储服务取得行锁后重新核算，分配不足就抛出异常。回滚保存点会释放其间取得的库存锁。':
    id==='stock'?'分配成功后释放保存点，库存行仍由外层事务锁定。其他连接要等事务结束，才能锁住同一行。':
    payment?'支付成功无法保证库存仍够用。建单失败后进入退款或撤销处理，已提交的临时预留仍需单独查看。':
    '建单提交前发生异常，库存分配与订单一并撤销。登记在事务上的提交后回调也不会触发。';
  const detail=businessGraph(c).nodes.get(point.vertex);
  return `<div class="insight-pad domain-pane st-pane">
    <div class="lens-head"><div class="insight-position">
      ${btn('chain-back',icon('arrow-left',15)+'业务图','back-graph')}
      ${btn('dm-tab:summary',icon('corner-up-left',14)+'返回节点','text-link')}
      <span class="grow"></span>${tag('实测 · '+DATA.lockProof.engine,'teal')}
    </div><h2>库存分配 · 并发时序</h2>${menuTabs(choices,id,'lc-stock-trace','并发场景')}</div>
    <div class="lens-body"><div class="st-summary"><b>${esc(proof.title)}</b><small>${esc(context)}</small></div>
    <p class="st-scope">${id==='race'||payment?'实验在预检后注入并发写入':id==='rollback'?'实验在提交前注入异常':'实验用第二个连接尝试锁定同一行'}${id==='rollback'?'':' · 55P03 表示未取得锁'}</p>
    <div class="st-trace"><div class="st-scale"><span>事件</span><b>A · 结算服务</b><b>B · 并发连接</b></div>
      ${rows.map((r,j)=>btn('lc-stock-trace:'+id+':'+j,`<i>T${r.time}</i>${event(r,'A')}${event(r,'B')}`,
        'st-lane '+(i===j?'current ':'')+(r.actor==='B'?'other':''),'','aria-pressed="'+(i===j)+'"')).join('')}
    </div>
    <div class="st-select">${btn('dm-tab:summary',icon('workflow',14)+'T'+point.time+' · '+esc(detail.label)+icon('arrow-up-right',12),'text-link')}
      <span class="grow"></span>${btn('lc-stock-trace:'+id+':'+(i-1),icon('chevron-left',14),'fl-control','上一个事件',i?'':'disabled')}
      ${btn('lc-stock-trace:'+id+':'+(i+1),icon('chevron-right',14),'fl-control','下一个事件',i===rows.length-1?'disabled':'')}</div>
    <div class="st-why"><div class="d-flex">${icon('lock',14)}<b>仓储服务 · 行锁</b>
      ${ormButton('Stock','allocate','为什么？','methods','text-link')}</div><p>${esc(explanation)}</p>
      <div class="lr-links">${ormButton('Stock','quantity','实物库存')}${ormButton('Stock','quantity_allocated','已分配量')}
        ${toSource(target,'行锁')}${toSource(anchor,'累加表达式')}</div>
    </div>
    <div class="d-section"><h3>实现与观测</h3>
      <p>成功时新增 ${ormButton('Allocation','','Allocation','fields','lr-mention')} 并累加
        ${ormButton('Stock','quantity_allocated','Stock.quantity_allocated','fields','lr-mention')}，实物库存保持不变。</p>
      <div class="d-flex">${btn('flow-view:tx',icon('lock',13)+'事务边界','lr-chip')}
        ${btn('lc-orm:Stock:db:quantity_allocated',icon('database',13)+'warehouse_stock','lr-chip')}
        ${btn(payment?'flow-export-proof':'dm-export-locks',icon('download',13)+'下载实测记录','lr-chip')}</div>
      ${originFold(proof.source,'本次观测的源码依据')}
      <p class="d-note">${esc(scope)}</p>
      <p class="d-note">时间线按观测顺序排列。图上高亮与事件相邻的业务节点，B 的探针由实验注入。</p>
    </div>
    ${btn('lc-topic:stock',icon('activity',16)+'切换到库存扣减示例 · 比较 6 种交错'+icon('arrow-right',14),'action-path')}
    </div></div>`;
}
