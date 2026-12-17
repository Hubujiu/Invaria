// The business outcome and the implementation of a critical section are two
// independent joins. A reference to a row never promotes the caller to its owner.
function operationJoin(key){
  const op=DATA.stockOperations[key];
  if(!op)return '';
  return btn('dm-method:'+key,icon('layers',16)+`<span><b>${esc(op.owner)} · ${esc(op.name)}()</b><small>${esc(op.title)} · 查看谁负责并发控制</small></span>`+icon('chevron-right',13),'d-line owner-jump');
}
function operationsFor(key){
  return Object.entries(DATA.stockOperations).filter(([,op])=>op.entity===key);
}
function entityViews(key){
  return (operationsFor(key).length||declaredMethods(key).length)?[dataTabs[0],['methods','方法与并发'],...dataTabs.slice(1)]:dataTabs;
}
function stockMethodTabs(){
  const op=DATA.stockOperations[lens.method];
  const items=operationsFor(lens.entity).map(([k,m])=>btn('dm-method:'+k,
    `<b>${m.kind==='entity'?'实体方法':k==='fulfill'?'履约服务':k==='preorder'?'预购服务':'分配服务'}</b><code>${esc(m.name)}()</code>`,'fl-method '+(op===m?'chosen':''))).join('');
  return '<div class="fl-methods">'+items+'</div>';
}
function stockMethodDetail(){
  const op=DATA.stockOperations[lens.method]||DATA.stockOperations.decrease;
  const group=DATA.lens.virtual[lens.method];
  const jumps=lens.method==='preorder'?[['checkout','allocate','提交订单','preorderAllocate'],['draft','draftAllocate','草稿转订单']]:lens.method==='fulfill'?[['fulfill','package','发货履约']]:lens.method==='allocate'?
    [['checkout','allocate','提交订单'],['draft','draftAllocate','草稿转订单']]:[];
  return `<div class="d-intro">
      <div class="d-flex">${tag(op.owner,op.kind==='entity'?'teal':'purple')}<b>${esc(op.title)}</b></div>
      <p><code>${esc(op.module+'.'+op.name)}()</code></p><p>${esc(op.summary)}</p>
      ${group?btn('lc-virtual:'+group.id,icon('circle-dashed',14)+'虚拟实体 · '+esc(group.title)+icon('arrow-up-right',12),'lr-chip'):''}
      ${lens.method==='allocate'?btn('lc-stock-trace:race',icon('activity',14)+'库存并发时序','lr-chip'):''}
      <div class="d-flex">${op.fields.map(f=>btn('dm-entity:'+op.entity+':fields:'+f,esc(op.entity+'.'+f)+icon('chevron-right',11),'d-chip')).join('')}</div>
    </div><div class="d-section"><h3>并发控制的范围</h3>
      <p>${esc(op.protection)}</p><p class="test-gap">${esc(op.limit)}</p>
      <div class="d-flex">${jumps.map(([chain,id,title,branch])=>btn('chain:'+chain+':'+id+(branch?':branch~'+branch:''),esc(title)+icon('arrow-up-right',12),'d-chip')+btn('chain:'+chain+':'+id+':tx',icon('lock',12)+'事务边界','text-link')).join('')}</div>
      ${!jumps.length?'<p class="d-note">当前收录的分配和履约路径均使用仓储服务。下方是 Stock 实体全部相关链路，不能据此认定调用了这个实例方法。</p>':''}
    </div>
    <div class="d-section"><h3>声明与实际调用</h3>${originRows(op.refs)}</div>${operationEvidence(lens.method)}`;
}
function flowNavigation(c,id){
  const ix=businessGraph(c),from=ix.incoming.get(id),to=ix.outgoing.get(id);
  const prev=from.map(e=>btn('flow-edge:'+e.id+':back',icon('arrow-left',13)+esc(ix.nodes.get(e.from).label),'text-link')).join('');
  const next=to.map(e=>btn('flow-edge:'+e.id,esc(ix.nodes.get(e.to).label)+icon('arrow-right',13),'text-link')).join('');
  return `<div class="d-section fl-nav">${prev?'<div class="d-flex"><small>来自</small>'+prev+'</div>':''}
    ${next?'<div class="d-flex"><small>去向</small>'+next+'</div>':btn('saleor-mode:chains','返回功能链路'+icon('arrow-right',13),'text-link')}</div>`;
}
function flowDestinations(c,id){
  const ix=businessGraph(c),out=ix.outgoing.get(id),node=ix.nodes.get(id);
  const links=out.map(e=>{
    const to=ix.nodes.get(e.to);
    return btn('flow-edge:'+e.id,`<span><small>${esc(e.when)}${e.kind==='loop'?' · 回到前序节点':''}</small><b>${esc(to.label)}</b></span>${icon('arrow-right',14)}`,'fl-exit '+e.kind,e.signal+' → '+to.label);
  }).join('');
  const quick=c.id==='checkout'&&id==='allocate'?`<div class="d-flex fl-actions">${btn('flow-run:'+lens.path+'-race',icon('activity',14)+'重放分配时缺货','text-link')}
      ${btn('flow-run:'+lens.path+'-success','对照成功分配','text-link')}</div>`:'';
  return `${stockTraceEntry(c,id)}${node.owner?operationJoin(node.owner):''}
    ${out.length>1?'<div class="fl-exits">'+links+'</div>':''}${quick}`;
}
const observedSteps={
  entry:'进入 checkoutComplete',checkoutFound:'读取到结算单',checkoutMissing:'查找结算单时发生校验错误',
  entryLookup:'按原令牌查找已有订单',readLines:'读取商品行和不可用规格',
  transaction:'进入交易记录路径',payment:'进入支付对象路径',insertOrder:'写入待提交订单',
  precheckPassed:'库存预检通过',insertLine:'写入订单行',allocateStocks:'调用 allocate_stocks',
  lockStock:'锁定候选库存行',allocationReady:'试分配数量满足需求',insertAllocation:'写入 Allocation',
  updateAllocated:'更新 Stock.quantity_allocated',deleteCheckout:'删除已完成的结算单',commit:'提交当前事务',
  orderCreated:'调用建单通知探针',confirmation:'调用确认邮件探针',response:'得到 GraphQL 响应',
  precheckFailed:'预检可用量不足',insufficientStock:'抛出 InsufficientStock',failureHandler:'执行结算失败处理',
  rollback:'外层事务回滚',toValidationError:'封装为 ValidationError',graphqlErrors:'生成 GraphQL 错误',
  competitorCommitted:'另一连接把实物库存改为 1 并提交',allocationFailed:'逐仓试分配未分足',
  rollbackSavepoint:'回滚一层保存点',reserve:'写入临时预留',gateway:'调用模拟支付网关',
  refundOrVoidRequested:'触发退款或撤销请求，使用模拟网关',
  deactivatePayment:'模拟网关停用支付对象',requireAction:'模拟网关要求额外确认',registerRefund:'模拟网关登记退款处理中',
  refundOngoing:'查询到正在处理的退款',noRefund:'未发现正在处理的退款',postPaymentResult:'返回订单和支付确认要求',
  checkoutRemoved:'独立连接删除结算单并提交',lookupOrder:'按原令牌查找非草稿订单',
  quotaPassed:'预购预检通过',quotaFailed:'预购预检失败',allocatePreorders:'调用 allocate_preorders',
  quotaCommitted:'独立连接将渠道上限改为 1 并提交',lockQuota:'锁定规格渠道记录',quotaReady:'试分配得到预购记录',
  quotaRejected:'试分配得到预购缺额',insertPreorder:'写入 PreorderAllocation'
};
function checkoutStates(v){
  const {before,after}=v;
  const rows=[
    ['渠道启用','Channel.is_active','channelActive'],['结算单商品行数','CheckoutLine','checkoutLineCount'],
    ['实物库存','Stock.quantity','quantity'],['已分配','Stock.quantity_allocated','quantityAllocated'],
    ['普通分配记录数','Allocation','allocationCount'],['临时预留','Reservation.quantity_reserved','reservationQuantity'],
    ['渠道上限','ProductVariantChannelListing.preorder_quantity_threshold','channelLimit'],
    ['全局上限','ProductVariant.preorder_global_threshold','globalLimit'],
    ['预购分配件数','PreorderAllocation.quantity','preorderQuantity'],
    ['预购行的临时库存预留','Reservation.quantity_reserved','preorderStockReserved'],
    ['预购额度预留','PreorderReservation.quantity_reserved','quotaReserved'],
    ['支付有效','Payment.is_active','paymentActive'],['退款中记录数','Transaction · REFUND_ONGOING','pendingRefunds'],
    ['订单数','Order','orderCount'],['订单行数','OrderLine','orderLineCount'],['结算单存在','Checkout','checkoutExists']
  ];
  const show=x=>x===false?'否':x===true?'是':x;
  const visible=rows.filter(([,,key])=>Object.hasOwn(before,key)&&(key!=='preorderStockReserved'||v.precheck||v.entry));
  return `<h3>请求前后的数据库</h3>
    ${v.precheck&&v.quotaCheck?'<p class="d-note">普通行与预购行各两件。前四项是普通行数据。预购行的临时库存预留与预购额度预留单独列出。</p>':''}
    <table class="probe-table"><thead><tr><th>表与字段</th><th>请求前</th><th>请求后</th></tr></thead><tbody>
      ${visible.map(([name,field,key])=>`<tr class="${before[key]!==after[key]?'outcome-changed':''}"><td>${ormButton(field.split('.')[0],field.split('.')[1],name,'fields','lr-mention')}<small> ${field}</small></td><td>${show(before[key])}</td><td>${show(after[key])}</td></tr>`).join('')}
    </tbody></table>`;
}
function serviceObservation(v){
  const {precheck:p,allocation:a,quotaCheck:q,quotaResult:result,postPayment:payment}=v;
  if(v.entry){
    const e=v.entry;
    return `<h3>入口返回值</h3><div class="fl-return">
      <b>get_checkout()</b><code>${e.checkoutFound?'Checkout':'raise ValidationError'}</code>
      ${e.checkoutFound?`<b>fetch_checkout_lines()</b><code>([], [])</code>`:
        `<b>get_by_checkout_token()</b><code>${e.orderFound?'Order':'None'}</code>`}</div>
      <p>本次请求未进入支付分流，也没有调用分配服务。</p>
      ${e.previousRequest?btn('flow-run:'+e.previousRequest+':orderResult',icon('corner-up-left',13)+'对照首次建单','text-link'):''}`;
  }
  const lock=(row,object)=>row?.lockState?`<p class="d-note">另一连接立即锁定${object}时得到 ${esc(row.lockState)}，同一行已被持锁。</p>`:'';
  const shortage=q?'预购缺额保留触发限制时的可用额度。':a?'普通分配失败时明细固定填写 0，锁内实际可用量见上方。':'预检阶段保留当时计算的可用量。';
  return `<details open class="d-fold"><summary>服务输入与返回值${icon('chevron-down',13)}</summary><div>
    ${p?`<p>普通库存请求 ${p.requested} 件。预检可用 ${p.available} 件，${p.passed?'通过':'不足，未进入库存分配'}。</p>`:''}
    ${q?`<p>预购请求 ${q.requested} 件。预检时渠道可用 ${q.channel} 件，全局可用 ${q.globalAvailable} 件，${q.passed?'通过':'超限，未进入分配'}。</p>`:''}
    ${payment?`<div class="fl-return"><b>complete_checkout_post_payment_part()</b>
        <code>(${payment.order?'Order':'None'}, ${payment.actionRequired?'True':'False'}, ${esc(JSON.stringify(payment.actionData))})</code></div>`:''}
    ${v.refundOngoing!=null?`<p><code>_is_refund_ongoing() → ${v.refundOngoing?'True':'False'}</code></p>`:''}
    ${v.lookupFound===false?'<p><code>get_by_checkout_token() → None</code>，结算服务提前返回 <code>(None, False, {})</code>。</p>':''}
    ${a?`<p>普通库存锁内可用 ${a.available} 件，试分配 ${a.candidateQuantity} 件。本次请求的临时预留不重复扣除。</p>
      <div class="fl-return"><b>_create_allocations()</b><code>${a.shortages.length?
        '(含 InsufficientStockData 的清单, [])':'([], 含 Allocation 的清单)'}</code>
      <b>allocate_stocks()</b><code>${a.shortages.length?'raise InsufficientStock(清单)':'正常结束 · None'}</code></div>${lock(a,'库存行')}`:''}
    ${result?`<p>锁内渠道可用 ${result.channel} 件，${result.globalAvailable===null?'渠道已超限，提前返回，未继续比较全局额度。':'全局可用 '+result.globalAvailable+' 件。'}</p>
      <div class="fl-return"><b>_create_preorder_allocation()</b><code>${result.shortage!==null?
        '(None, InsufficientStockData(…))':'(PreorderAllocation, None)'}</code>
      <b>allocate_preorders()</b><code>${result.shortage!==null?'raise InsufficientStock(清单)':'正常结束 · None'}</code></div>${lock(result,'规格渠道记录')}`:''}
    ${v.failure?`<p>异常明细 <code>available_quantity = ${v.failure.availableQuantity}</code>。${shortage}接口未返回这个数。</p>`:''}
  </div></details>`;
}
function inventoryObservation(v,report){
  const {response}=v,err=response.errors[0];
  const errors=err?`<b>errors[0].code</b><code>${esc(err.code)}</code>
    <b>errors[0].field</b><code>${esc(String(err.field))}</code>`:'<b>errors</b><code>[]</code>';
  return `<div class="fl-evidence"><div class="d-flex">${tag('实测 · HTTP '+response.status,'teal')}<b>${esc(v.title)}</b></div>
    <p>${esc(v.summary)}</p><dl class="fl-signal"><b>order</b><code>${response.order?v.entry?'返回原订单，标识和编号已核对':'已返回，数据库已核对':'null'}</code>
    ${errors}<b>confirmationNeeded</b><code>${response.confirmationNeeded}</code></dl>
    ${serviceObservation(v)}${checkoutStates(v)}
    ${v.branch==='race'?'<p class="d-note">实物库存由另一个连接在预检通过后改为 1。请求失败不会撤销另一个连接已提交的修改。</p>':''}
    <details class="d-fold"><summary>实测执行顺序 · ${v.trace.length} 项${icon('chevron-down',13)}</summary>
      <div><ol class="fl-trace">${v.trace.map(event=>'<li>'+esc(observedSteps[event]||event)+'</li>').join('')}</ol></div></details>
    ${originFold(v.source,'请求与观测位置')}
    <p class="d-note">${esc(report.engine)} · ${esc(report.scope)}</p>
    ${btn(report===DATA.checkoutExits?'flow-export-proof:exits':'flow-export-proof',icon('download',13)+'下载本组 '+report.cases.length+' 次请求记录','text-link')}</div>`;
}
function checkoutRunLinks(choices,vertex){
  return choices.map(z=>btn('flow-run:'+z.id+':'+vertex,esc(z.title)+icon('arrow-up-right',12),
    'd-chip '+(lens.scenario===z.id?'selected':''))).join('');
}
function checkoutChoices(vertex){
  const quota=['preorderCheck','preorderAllocate'].includes(vertex);
  const cases=DATA.businessFlows.checkout.scenarios.filter(s=>s.walk.includes(vertex)&&(!quota||s.family==='preorder'));
  if(!cases.length)return '';
  const groups=Object.entries(checkoutFamilies).map(([key,label])=>{
    const rows=cases.filter(z=>z.family===key);
    if(!rows.length)return '';
    const links='<div class="d-flex">'+checkoutRunLinks(rows,vertex)+'</div>';
    return cases.length<=6?links:`<details class="d-fold" ${rows.some(s=>s.id===lens.scenario)?'open':''}>
      <summary>${label} · ${rows.length} 次${icon('chevron-down',13)}</summary>${links}</details>`;
  }).join('');
  return (quota?'<p class="d-note">仅列出含预购行的请求。实验用 ORM 预置预购标记。</p>':'')+groups;
}
function branchProofPanel(c,n,run){
  if(c.id!=='checkout')return '';
  const scenarios=DATA.businessFlows.checkout.scenarios;
  const shared=['precheckError','handleShort','stockError','writeAllocation'].includes(n.id);
  const selected=run||(!shared&&n.sample&&scenarios.find(s=>s.id===lens.path+'-'+n.sample));
  if(!selected){
    const options=checkoutChoices(n.id);
    if(!options)return '';
    return `<div class="d-section"><h3>可对照的实测请求</h3>
      ${n.id==='writeAllocation'?'<p class="d-note">写入普通分配后，后续预购超限仍可触发回滚。选择请求核对最终状态。</p>':
        shared?'<p class="d-note">普通库存不足和预购超限都会来到这里。选择一次请求，核对当时的触发条件与持久状态。</p>':''}
      ${options}</div>`;
  }
  const report=selected.family==='stock'?DATA.branchProof:DATA.checkoutExits;
  const sample=report.cases.find(z=>z.id===selected.proof);
  const choices=scenarios.filter(z=>z.branch===selected.branch&&z.walk.includes(n.id));
  return `<div class="d-section">
    <div class="d-flex"><h3>${run?'这次请求的结果':'对应的实测请求'}</h3>
      ${tag(checkoutPathLabel(sample),'purple')}</div>
    ${!sample.quotaCheck&&['preorderCheck','preorderAllocate'].includes(n.id)?'<p class="d-note">这次请求没有预购商品，未执行预购额度核算或写入。</p>':''}
    ${choices.length>1?'<div class="d-flex fl-actions">'+checkoutRunLinks(choices,n.id)+'</div>':''}
    ${inventoryObservation(sample,report)}</div>`;
}
function branchInsight(c){
  const ix=businessGraph(c),n=businessSelection(c),run=ix.graph.scenarios.find(s=>s.id===lens.scenario);
  const into=ix.incoming.get(n.id),out=ix.outgoing.get(n.id);
  const cards=(list,inverse)=>list.map(e=>{
    const id=inverse?e.from:e.to,adj=ix.nodes.get(id);
    const on=run&&(inverse?run.walk[lens.visit-1]===id:run.walk[lens.visit+1]===id);
    return btn('flow-edge:'+e.id+(inverse?':back':''),`<span><b>${inverse?esc(adj.label)+' → '+esc(e.when):esc(e.when)+' → '+esc(adj.label)}</b>
      <small>${esc(e.signal)}</small></span>${icon('chevron-right',13)}`,'d-line fl-link '+(on?'selected':''));
  }).join('');
  const owned=n.owner?operationJoin(n.owner):'';
  const k=({result:'完成',wait:'等待处理',error:'异常分支',decision:'条件判断',task:'异步任务',branch:'业务分支',step:'业务动作'})[n.kind];
  return `<div class="insight-pad domain-pane"><div class="lens-head">
    <div class="insight-position">${btn('chain-back',icon('arrow-left',15)+'业务图','back-graph')}${esc(c.title)} · ${k}
      <span class="grow"></span>${run?tag(run.illustration?'示意':'实测',run.illustration?'purple':'teal'):tag('源码依据')}</div>
    <h2>${esc(n.label)}</h2><div class="d-flex">
      ${btn('dm-tests:'+n.step,icon('flask-conical',13)+'关联测试','d-chip')}
      ${n.owner?btn('dm-method:'+n.owner,icon('layers',13)+'方法与并发','d-chip'):btn('dm-tab:data',icon('database',13)+'相关实体','d-chip')}
      ${btn('flow-view:tx',icon('lock',13)+'事务与锁','d-chip')}
      ${btn('dm-tab:api',icon('route',13)+'接口','d-chip')}
    </div></div><div class="lens-body">
      ${stockTraceEntry(c,n.id)}
      <div class="d-intro"><b>${esc(n.caption)}</b><p>${lrMentions(n.summary,n.step)}</p>${lrBranchEntities(n.step)}</div>
      ${n.id==='short'?'<div class="fl-return"><b>试分配返回</b><code>([InsufficientStockData(…)], [])</code><b>仓储服务抛出</b><code>InsufficientStock</code></div>':''}
      ${into.length?'<div class="d-section"><h3>什么条件会来到这里</h3>'+cards(into,true)+'</div>':''}
      ${out.length?'<div class="d-section"><h3>接下来</h3>'+cards(out,false)+'</div>':'<p class="d-note">本次请求或任务在这里结束。</p>'}
      ${owned}${branchProofPanel(c,n,run)}
      <div class="d-section"><h3>实现位置</h3>${originRows(n.refs)}</div>
      ${btn('flow-run::'+n.step,icon('corner-up-left',14)+'回到 '+esc(businessSteps[n.step].label),'text-link')}
    </div></div>`;
}
