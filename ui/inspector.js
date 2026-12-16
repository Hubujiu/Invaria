function inspectorHead(i,label,extra='',back=false) {
  return `<div class="inspect-heading">${back?ib('detail-back','arrow-left','返回规则检查'):icon(i,18)}
    <strong>${label}</strong><span class="grow"></span>${extra}
    ${ib('hide-panel','x','关闭详情','mobile-close')}
  </div>`;
}
function inspector() {
  const [type,id]=S.detail.split(':');
  if(type==='cap') return capabilityPanel(id);
  if(type==='order') return orderPanel(id);
  if(type==='task') return taskPanel(id);
  const gate=gateState(), stale=gate[3]==='stale', state=gate[3], report=validReport();
  const failed=report?.results.filter(r=>r.status!=='pass').length || 0;
  const count=report&&!S.error&&!S.busy?`<span class="pass-count"><b>${passed()}</b> / ${rules.length} 通过</span>`:
    tag(S.busy?'运行中':S.error?'执行异常':S.previous?'已过期':'待验证',gate[1]);
  const bars=activeRules().map(r=>`<i class="${statusColor(ruleStatus(r.id))}" title="${esc(r.title)} · ${statusWord(ruleStatus(r.id))}"></i>`).join('');
  let banner='';
  if(policyChanged()) banner=`<div class="inline-notice orange">${icon('shield-alert',17)}<div><strong>验收标准已改变</strong>
    <p>这组结果使用了不同的检查条件，不能直接放行。</p>${btn('dialog:diff','查看标准变更'+icon('arrow-right',14),'text-link')}</div></div>`;
  else if(S.error) banner=`<div class="inline-notice red">${icon('circle-alert',17)}<div><strong>检查异常，合并仍阻塞</strong><p>${esc(S.error)}</p></div></div>`;
  else if(stale) banner=`<div class="inline-notice orange">${icon('clock-3',17)}<div><strong>${S.previous?'代码已变更，证据已过期':'尚无当前版本的证据'}</strong>
      <p>${S.previous?'旧结果属于 '+versionOf(S.previous.report)+'。':''}请为 ${versionOf(current())} 运行验证。</p>
      ${btn('verify',icon('play',14)+'验证当前版本','text-link')}</div></div>`;
  else if(report?.gaps?.length) banner=`<div class="inline-notice orange">${icon('circle-alert',17)}尚未建模或缺失的文件 · ${esc(report.gaps.join(', '))}</div>`;
  return inspectorHead('shield-check','规则检查',count)+
    `<div class="inspector-scroll">
      <div class="result-bars" role="img" aria-label="${passed()} 项通过，${failed} 项失败">${bars}</div>
      ${banner}
      <div class="rule-stack">${activeRules().map(r=>ruleRow(r)).join('')}</div>
      ${RB.cases.length?rulesLink():''}
      ${suggestion(state)}
      <div class="evidence-foot">
        ${report?btn('dialog:run',icon(report.browser?'laptop':'database',14)+'<span>'+esc(report.browser?'浏览器复验':'SQLite 实测')+' · <span class="mono">'+versionOf(report)+'</span></span>'+icon('chevron-right',14),'run-link','查看完整运行记录'):
        btn('go:history',icon('history',15)+'查看历史验证记录'+icon('chevron-right',14),'run-link')}
      </div>
    </div>`;
}
function ruleRow(r) {
  const open=S.activeRule===r.id;
  const state=ruleStatus(r.id);
  const result=getResult(r.id);
  const bad=state==='fail'||state==='error';
  const msg=(r.id==='INV-01'&&state==='fail'&&validReport()?.runs.some(run=>run.sequence==='ABAB'&&outcome(run)==='超卖'))?
    '只剩 1 件库存，订单 A 和 B 却都收到了预占成功的结果。':
    r.id==='ORD-01'&&state==='fail'&&S.rev==='payment'?'库存不足时，订单已被拒绝，支付入口却仍然开放。':result?.message||r.then;
  return `<div class="check-entry ${open?'open':''} ${state}">
    ${btn('rule:'+r.id,checkIcon(state,18)+'<span>'+esc(r.title)+'</span>'+icon(open?'chevron-up':'chevron-right',15),'rule-title','','aria-expanded="'+open+'"')}
    ${open?`<div class="rule-more"><p>${esc(msg)}</p>
      <div class="rule-actions">
        ${r.id==='INV-01'&&result&&state==='fail'?btn('replay',icon('play',14)+'回放反例','replay-btn'):
          btn('dialog:rule:'+r.id,icon('scroll-text',14)+'规则详情','text-link')}
        ${result?btn('dialog:evidence:'+r.id,'查看证据'+icon('chevron-right',14),'text-link '+(bad?'red-text':'')):''}
      </div></div>`:''}
  </div>`;
}
function suggestion(state) {
  let i='lightbulb',label='修复建议',text='在写入时检查剩余库存，将判断和扣减放在同一条 SQL 语句中。', action='dialog:fix',actionLabel='查看修复方案';
  if(S.busy) {i='loader-circle';label='正在验证';text='检查器将重新执行所有必需检查。';action='';}
  else if(state==='stale'||state==='error') {
    i='shield-alert';label='合并仍受阻';text='切换版本和采纳方案不会产生通过结果。需要检查当前代码与全部必需规则。';
    action='dialog:diff';actionLabel='查看本次差异';
  } else if(state==='extra-fail'||state==='extra-stale'){
    i='shield-alert';label='回归条件';text=recipeSummary()+'。请检查保存的业务场景。';action='recipes';actionLabel='查看回归条件';
  } else if(state==='policy'&&S.rev==='work') {
    i='shield-alert';label='人工审查';text='检查条件或配置已被修改。请先核对变化，再用受信任的基线执行检查。';action='dialog:diff';actionLabel='查看标准变更';
  } else if(state==='policy') {
    i='scale';label='人工审查';text='只看余额会漏掉重复放行。请对照原规则，确认业务承诺是否被削弱。';action='dialog:fix';actionLabel='对照原始规则';
  } else if(state==='pass'||state==='offline') {
    i='shield-check'; label=state==='pass'?'满足本地检查条件':'浏览器检查已通过';
    text=state==='pass'?'当前版本已通过全部必需检查。可以继续审查下一次改动。':'本次运行使用内存适配器，尚未在这里重跑 SQLite 合并预检。';
    action='dialog:next';actionLabel='试试下一次改动';
  } else if(S.rev==='payment') {
    text='将支付准入收紧到待支付状态。缺货与已取消订单都不能付款。';actionLabel='查看修复方案';
  } else if(S.rev==='work'){
    i='file-search'; label='审查工作区';text='根据失败证据修改本地源码，再重新读取工作区。';action='workspace';actionLabel='重新读取工作区';
  }
  return `<section class="suggestion">
    <h3>${icon(i,17)}${label}</h3><p>${text}</p>
    ${action?btn(action,actionLabel+icon('arrow-right',15),'button suggestion-btn'):''}
    ${['pass','offline'].includes(state)?btn('coverage',icon('scan-search',15)+'六项全过，还会漏掉什么？','text-link lab-cue'):''}
  </section>`;
}
function sourceLink(file,line=0,label='') {
  return btn('source:'+file+':'+line,icon('file-code-2',16)+`<span>${esc(label||file)}${line?':'+line:''}</span>`+icon('chevron-right',14),'source-link',file);
}
function section(title,html) { return `<section class="info-section"><h4>${title}</h4>${html}</section>`; }
function capabilityPanel(id) {
  const [key,name,path,desc,input,output,scenario,ruleIds]=capabilities[id];
  const mod=modules[key];
  const file=pathFor(path), text=current().sources[file]||'';
  const line=Math.max(1,text.split('\n').findIndex(l=>l.includes(({release:'release(id)',balance:'available(sku)',authorize:'function paymentFor'})[id] || 'function '+id))+1);
  return inspectorHead(null,'业务职责','',true)+`<div class="detail-scroll">
    <div class="detail-title">${tile(mod.i,mod.c)}<div><span>${mod.name}</span><h2>${name}</h2></div></div>
    <p>${desc}</p>${orbitCompare(id)}
    ${section('输入与输出',`<dl class="contract"><dt>输入</dt><dd>${input}</dd><dt>输出</dt><dd>${output}</dd><dt>数据归属</dt><dd>${mod.owns}</dd></dl>`)}
    ${section('实现位置',sourceLink(file,line)+(id==='reserve'?sourceLink(pathFor('inventory/sqlite'),39):''))}
    ${section('关联规则',ruleIds.map(r=>btn('dialog:rule:'+r,checkIcon(ruleStatus(r),16)+esc(ruleBy(r).title)+icon('chevron-right',14),'simple-row')).join(''))}
    ${btn('scenario:'+scenario,'查看'+scenarios[scenario].title+'场景'+icon('arrow-right',15),'button soft full')}
  </div>`;
}
function orderPanel(id) {
  const report=shownReport();
  const row=report?.runs?.find(r=>r.sequence==='ABAB');
  const commit=row?.trace.find(t=>t.client===id&&t.op==='commit');
  const success=S.expected?id==='A':commit?.status==='pending';
  const issue=id==='B'&&success&&row?.trace.some(t=>t.client==='A'&&t.status==='pending');
  return inspectorHead(null,'订单详情','',true)+`<div class="detail-scroll">
    <div class="detail-title">${tile('receipt-text','blue')}<div><span>订单服务</span><h2>订单 ${id}</h2></div></div>
    <p>${S.expected?'预期路径':validReport()?'本次检查':'上次检查'} · 订单 ${id} 申请 1 件商品。此路径中 A 先提交，B 随后提交。</p>
    ${section('订单状态',`<dl class="contract"><dt>读取库存</dt><dd>1 件</dd><dt>预占结果</dt><dd>${success?'预占成功':'库存不足'}</dd><dt>当前状态</dt><dd>${success?'待支付':'已拒绝'}</dd></dl>`)}
    ${issue?'<div class="inline-notice red">'+icon('triangle-alert',17)+'A 已拿到最后一件商品。B 却用旧库存再次获得了成功凭证。</div>':''}
    ${section('实现位置',sourceLink(pathFor('orders/checkout'),3)+sourceLink(pathFor('payments/authorize'),2))}
    ${validReport()?btn('replay',icon('play',15)+'回放实际执行顺序','button soft full'):''}
  </div>`;
}
function taskPanel(id) {
  const tasks=taskList(), t=tasks.find(k=>k.id===id);
  const buttons={
    spec:['dialog:rule:INV-01','查看原始规则'], change:['dialog:diff','查看代码差异'],
    tests:['source:checks/scenarios.mjs:1','查看检查实现'],verify:['verify','重新验证'],
    review:['mark-review',t.done?'撤销人工复核':'记录已复核']
  };
  const explanations={
    spec:'明确什么条件允许预占成功，什么条件必须拒绝。修改规则需要单独审查。',
    change:'记录本版本实际变动的源文件。实现完成后还要等待独立的检查结果。',
    tests:'每一条业务规则必须关联可执行检查。任务的前置条件只表达工作先后。',
    verify:'执行完检查即完成此任务。即使检查结果失败，任务依然算已执行。',
    review:'核对影响路径、反例和未覆盖范围。复核记录仅保存在此浏览器，不会改变合并条件。'
  };
  return inspectorHead(null,'任务详情','',true)+`<div class="detail-scroll">
    <h2>${t.title}</h2><p>${explanations[id]}</p>
    ${section('三项独立状态',`<dl class="contract"><dt>任务进度</dt><dd>${t.done?'已完成':t.locked?'等待前置任务':'待处理'}</dd><dt>验证结果</dt><dd>${validReport()?passed()+' / '+rules.length+' 通过':'未验证'}</dd><dt>合并条件</dt><dd>${gateState()[0]}</dd></dl>`)}
    ${section('前置任务',t.depends.map(d=>btn('task:'+d,icon('git-branch',15)+tasks.find(t=>t.id===d).title,'simple-row')).join('')||'<p>无前置任务</p>')}
    ${btn(buttons[id][0],buttons[id][1]+' '+icon('arrow-right',15),'button soft full','',t.locked&&id==='review'?'disabled':'')}
  </div>`;
}
