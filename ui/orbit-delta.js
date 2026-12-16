// Orbit's execution diagram shows pass/fail. Its yellow annotation opens an
// independent version comparison, and cannot turn a test or gate green.
const orbitSteps={
  checkout:['提交订单',1],reserve:['提交订单',2],authorize:['提交订单',3],
  cancel:['取消订单',1],release:['取消订单',2],balance:['查询库存',1]
};
function orbitDelta(id){
  const rev=current(),cap=capabilities[id];
  if(!cap)return null;
  const own=pathFor(cap[2]);
  const related=id==='reserve'?[own,'src/inventory/index.mjs','src/inventory/sqlite.mjs','src/inventory/memory.mjs']:id==='release'?[own,'src/inventory/memory.mjs']:[own];
  const workflow=rev.policyChanges?.length&&id==='reserve';
  const files=workflow?[...rev.policyChanges,...related]:related;
  const chunk=text=>(text||'').split(/^diff --git /m).slice(1).find(part=>files.some(file=>part.split('\n')[0].endsWith(' b/'+file)));
  const parent=rev.parent&&chunk(rev.patch);
  const hit=parent||chunk(rev.diff);
  if(!hit)return null;
  const path=hit.split('\n')[0].split(' b/').at(-1);
  const old=parent?revisions[rev.parent]:revisions.base;
  const policy=!path.startsWith('src/');
  const [chain,index]=orbitSteps[id];
  return {chain,index,path,old,policy,patch:'diff --git '+hit};
}
function orbitLocation(){
  for(const id of ['authorize','reserve','cancel','checkout','release']){
    const info=orbitDelta(id);
    if(!info)continue;
    return btn('cap:'+id,icon('route',15)+info.chain+' · '+(info.policy?'验收规则':capabilities[id][1]),'meta-link impact-summary','查看'+capabilities[id][1]+'的变更');
  }
  return btn('tab:impact',icon('network',14)+'影响分析','meta-link impact-summary');
}
function orbitObservation(id,report){
  if(!report)return null;
  if(id==='reserve'){
    const row=report.runs?.find(run=>run.sequence==='ABAB')?.trace.at(-1);
    return row?row.confirmed+' 笔成功 · '+row.held+' 件预占':null;
  }
  if(id==='authorize'||id==='checkout'){
    const row=report.results.find(r=>r.test==='payment')?.cases?.find(c=>c.stock===0&&c.qty===1);
    if(!row?.order)return null;
    return id==='checkout'?row.order.status:row.order.payment==='ready'?'允许支付':'拒绝支付';
  }
  if(id==='cancel'||id==='release'){
    const balances=report.results.find(r=>r.test==='cancellation')?.balances;
    return balances?'库存 '+balances.join(' → '):null;
  }
  return null;
}
function orbitCompare(id){
  const info=orbitDelta(id);
  if(!info)return '';
  const {chain,index,patch,old,path,policy}=info;
  const evidence=validReport(),a=orbitObservation(id,old.report),b=orbitObservation(id,evidence);
  const input=({reserve:'1 件库存，两个请求都在写入前读到 1 件。',authorize:'没有库存，申请 1 件商品。',checkout:'没有库存，提交 1 件商品的订单。',cancel:'对同一笔订单连续取消两次。',release:'对同一笔订单连续取消两次。'})[id];
  const kind=policy?'规则变动':S.rev==='work'?'实现文件变化':'内部变化';
  const sample=policy?'<p class="scope-copy">检查器或规约发生变化，单独审查其内容，旧结果无法证明新标准足够严格。</p>':
    evidence?.browser?'<p class="scope-copy">浏览器复验使用内存库存。基线记录来自 SQLite，需在相同环境下再比较行为。</p>':
    a&&b?'<div class="sample-input">'+esc(input)+'</div>'+effectPair('SQLite 实测',a,b):
    '<p class="scope-copy">尚无可比较的当前运行结果。先看代码差异，验证后再比较行为。</p>';
  return `<div class="orbit-compare"><div class="evidence-line"><strong>${chain} · 第 ${index} 步</strong>${tag(kind,policy?'blue':'orange')}</div>
    ${sample}
    <div class="evidence-line"><span class="mono">${versionOf(old)} → ${versionOf(current())}</span>${btn('orbit-full:'+((old===revisions.base)?'base':'parent'),'完整 diff'+icon('expand',13),'text-link')}</div>
    <div class="patch-paper"><div class="patch-file">${icon('file-code',14)}<code>${esc(path)}</code></div>${compactPatch({patch},'')}</div></div>`;
}
