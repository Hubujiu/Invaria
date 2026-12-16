// Keep this counterexample separate from the selected review. Each column of
// the comparison is a real pair of Git commits with the same business source.
let qtyTrial=2;
let expandedTrial=false;
let trialBusy=false;
let trialError='';
let reranTrial=false;
function openCoverage() {
  if(S.dialog) closeDialog(true);
  closePop();stopReplay();
  S.page='rules';S.coverage=true;S.regressions=false;S.mobileNav=false;S.fullscreen=false;
  render();syncUrl();
  $('.page-scroll').scrollTop=0;
}
function coveragePage() {
  const info=DATA.coverage, expanded=expandedTrial, cells=info.snapshots;
  const [control,bug]=expanded?[cells.expanded,cells.repeated]:[cells.control,cells.broken];
  const old=bug.evidence, r=old.results.find(t=>t.id==='ORD-02');
  const buttons=btn('recipe-trial',icon('history',15)+'保存为回归条件','button ghost')+btn('dialog:trialCode',icon('code-xml',16)+'对照代码','button ghost')+
    (live?btn('rerun-trial',icon(trialBusy?'loader-circle':'play',16,trialBusy?'spinning':'')+(trialBusy?'实验运行中…':'重跑实验'),'button primary-button','',trialBusy?'disabled':''):
      btn('dialog:trialLog',icon('database',16)+'实测记录','button primary-button'));
  const row=x=>x.rows.find(c=>c.qty===qtyTrial);
  const result=row(bug);
  const display=(version,label)=> {
    const {balances}=row(version);
    return `<div class="lab-series"><div><strong>${label}</strong><code>${short(version.evidence.commit)}</code></div>${balances.map((balance,step)=>{
      const wrong=step>=2&&balance!==balances[0];
      return `<div class="lab-count ${wrong?'lost':step>=2?'restored':''}"><div>${[1,2,3].map(n=>'<i class="'+(n<=balance?'on':wrong?'missing':'')+'"></i>').join('')}</div>
        <span><b>${balance}</b> 件</span></div>`;
    }).join('')}</div>`;
  };
  const action=expanded?'切回原检查':'加入多件取消用例';
  const notice=result.correct?'只买 1 件时，两种实现恰好表现一致。把数量改为 2 或 3 件，就能看出差异。':
    '预占 '+qtyTrial+' 件，第一次取消只归还了 1 件。即使再次取消，仍少 '+(3-result.balances.at(-1))+' 件。';
  const counts=x=>x.evidence.results.filter(t=>t.status==='pass').length+' / '+x.evidence.results.length;
  const trialCell=(x,defect)=>`<div><span>${defect?'缺陷实现':'正常实现'}</span><span>${counts(x)}</span><span>${tag(!x.evidence.ok?'拦截':defect?'漏检':'通过',x.evidence.ok?defect?'orange':'green':'red',x.evidence.ok?defect?'circle-alert':'circle-check':'shield-x')}</span></div>`;
  return `<div class="page-scroll"><div class="page-wrap wide-wrap lab-page">
    ${btn('go:rules',icon('arrow-left',15)+'返回规则库','text-link gray-text lab-return')}
    ${pageHeader('六项检查全过，库存为什么还会少？','ORD-02 · 取消订单 · 4 个 Git 提交的对照实验',buttons)}
    ${trialError?'<div class="inline-notice red">'+icon('circle-alert',16)+esc(trialError)+' · 下方保留上次完整记录</div>':''}
    <div class="case-grid">
      <section class="page-card change-model">
        <div class="eyebrow">${icon('package',17)} 实际库存</div>
        <h2>取消一笔多件订单</h2>
        <p>故意引入一行改动，让取消操作每次只归还 1 件。两份实现从同样的 3 件库存出发。</p>
        <div class="measurement lab-chart">
          <div class="trial-qty"><strong>订单数量</strong><div class="segmented">${[1,2,3].map(n=>btn('trial-qty:'+n,n+' 件',n===qtyTrial?'selected':'','','aria-pressed="'+(n===qtyTrial)+'"')).join('')}</div></div>
          <div class="lab-series lab-times"><span>可用库存</span><span>初始</span><span>预占后</span><span>取消后</span><span>再取消</span></div>
          ${display(control,'正常实现')}${display(bug,'缺陷实现')}
          <div class="lab-ruling ${result.correct?'neutral':'red'}" aria-live="polite">${icon(result.correct?'info':'triangle-alert',16)}<span>${notice}</span></div>
        </div>
        <div class="case-presets">${btn('dialog:trialCode',icon('file-diff',15)+'查看缺陷代码','text-link')}<span class="grow"></span>
          ${btn('dialog:trialLog','原始轨迹与指纹'+icon('chevron-right',14),'text-link')}</div>
      </section>
      <div class="case-stack">
        <section class="page-card lab-verdict">
          <div class="block-heading"><h3>${icon('shield-check',17)} 检查能拦住吗？</h3>${tag(expanded?'扩展用例':'原有用例',expanded?'purple':'neutral')}</div>
          <p>${expanded?'在原来的 1 件订单之外，同一条规则新增 2 件和 3 件订单，核对归还数量。':'原检查只取消一笔购买 1 件的订单。写死归还 1 件，刚好能通过这个用例。'}</p>
          <div class="case-checks"><div><span>业务代码</span><span>规则通过</span><span>检查结论</span></div>${trialCell(control,false)}${trialCell(bug,true)}</div>
          <p class="scope-text">ORD-02 覆盖 ${r.count} 组输入。调整数量只切换观察记录，不会改动检查器。</p>
          ${btn('expand-trial',icon(expanded?'undo-2':'plus',16)+action,'button full '+(expanded?'ghost':'primary-button'))}
        </section>
        <section class="page-card">
          <div class="block-heading"><h3>${icon('git-compare',16)} ${expanded?'同一缺陷已被拦截':'怎么防止下次漏掉？'}</h3></div>
          <p>${expanded?'两次使用完全相同的业务源码。扩展后 ORD-02 对缺陷报错，正常实现仍然通过。':'把“按原数量归还”写进规则，再用相同的业务源码验证一次。'}</p>
          ${btn('dialog:trialCode:extension','查看规则和用例补丁'+icon('arrow-right',15),'text-link')}
        </section>
      </div>
    </div>
    <div class="map-caption">${icon('info',15)}${reranTrial?'本次重跑':'随附实测'} · ${when(info.at)} · SQLite。扩展用例使用独立实验基线，未修改当前审查或批准规则变更。</div>
  </div></div>`;
}
function trialCodeDialog(type) {
  const patch=type==='extension', info=DATA.coverage;
  return modal(patch?'扩展 ORD-02 的检查范围':'故意引入的一行缺陷',`
    <div class="change-summary"><h3>${patch?'首次取消要按原数量全额归还':'取消时把原数量替换为常量 1'}</h3>
    <p>${patch?'基于 fix/atomic-reserve 提交，增加 2 件和 3 件的取消、重复取消和重试检查。用例与规约必须单独审查。':'整笔订单只归还 1 件。只购买 1 件的测试无法区分这行改动。'}</p></div>
    ${diffHtml(patch?info.extension:info.fault)}`,
    btn('close','返回实验','button ghost')+'<span class="grow"></span>'+
    (patch?btn('trial-patch',icon('download',15)+'下载用例补丁','button primary-button'):
      btn('dialog:trialCode:extension','查看补强用例'+icon('arrow-right',15),'button primary-button')),'wide','file-diff');
}
function trialLogDialog() {
  const data=DATA.coverage;
  return modal('对照实验记录',`<p>每次检验使用独立的 Git 快照。表中的 src 树指纹来自 Git，同一实现两轮一致。检查器与规约的变化记录在完整报告里。</p>
    ${Object.entries(data.snapshots).map(([id,s])=>section(esc(s.branch),`<dl class="contract"><dt>提交</dt><dd class="mono">${s.evidence.commit}</dd>
      <dt>src 树</dt><dd class="mono">${s.tree}</dd>
      <dt>实测余额</dt><dd>${s.rows.map(d=>d.qty+' 件订单 · '+d.balances.join(' → ')).join('<br>')}</dd>
      <dt>检查结论</dt><dd>${s.evidence.ok?'通过':'阻塞'} · exit ${s.evidence.exitCode} · ${when(s.evidence.at)}</dd></dl>`)).join('')}
    ${section('在项目目录复现','<pre class="command-line">node scripts/coverage.mjs</pre>')}
    ${rawDetails(data,'完整实验报告')}`,
    btn('close','返回实验','button ghost')+'<span class="grow"></span>'+btn('export-trial',icon('download',15)+'导出实验','button primary-button'),'medium','database');
}
async function rerunTrial() {
  if(!live||trialBusy)return;
  trialBusy=true;trialError='';render();
  try {
    const output=await api('coverage','ord02');
    if(!Object.keys(DATA.coverage.snapshots).every(id=>output.snapshots?.[id]?.evidence?.commit===DATA.coverage.snapshots[id].evidence.commit))
      throw new Error('提交与实验版本不匹配');
    DATA.coverage=output;reranTrial=true;
    toast('已重跑 4 个提交，库存轨迹已更新');
  } catch(e) {
    trialError=e.message;
    toast('实验未完成','circle-alert');
  } finally {
    trialBusy=false;if(S.page==='rules'&&S.coverage)render();
  }
}
