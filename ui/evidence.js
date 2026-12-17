function ruleDialog(id){
  const r=ruleBy(id), result=getResult(id), status=ruleStatus(id);
  const src=current().sources['checks/scenarios.mjs']||'';
  const line=src.split('\n').findIndex(l=>l.includes('function '+r.test+'('))+1;
  const spec=(current().sources['spec/rules.json']||'').split('\n').findIndex(l=>l.includes('"'+id+'"'))+1;
  const scenarioBtns=r.scenarios.filter(k=>scenarios[k]).map(k=>btn('scenario:'+k,icon(scenarios[k].i,15)+scenarios[k].title,'scenario-link')).join('');
  return modal('业务规则 · '+esc(id),`
    <div class="block-heading"><h2>${esc(r.title)}</h2>${tag(statusWord(status),statusColor(status),statusIcon(status))}</div>
    <p>${esc(r.why)}</p>
    ${section('验收条件',`<dl class="contract"><dt>已知</dt><dd>${esc(r.given)}</dd><dt>当</dt><dd>${esc(r.when)}</dd><dt>应当</dt><dd>${esc(r.then)}</dd></dl>`)}
    ${section('对应场景','<div class="tag-list">'+scenarioBtns+'</div>')}
    ${section('规则与检查器',sourceLink('spec/rules.json',spec)+sourceLink('checks/scenarios.mjs',line)+
      (id==='INV-01'?btn('dialog:model',icon('flask-conical',16)+'比较并发模型'+icon('chevron-right',15),'simple-row'):''))}
    ${section('涉及的代码',r.files.map(file=>sourceLink(pathFor(file))).join(''))}`,
    btn('go:rules','规则库','button ghost')+'<span class="grow"></span>'+
      (result?btn('dialog:evidence:'+id,'查看证据'+icon('arrow-right',15),'button primary-button'):btn('verify','运行验证','button primary-button')),'','shield-check');
}
function schedulesTable(report){
  return `<div class="schedules-list">
    <div class="schedule-row header-row"><span>执行顺序</span><span>最终余额</span><span>成功预占</span><span>业务结果</span><span></span></div>
    ${report.runs.map((run,i)=>{
      const last=run.trace.at(-1),issue=outcome(run);
      return btn('replay:'+i,`<b class="mono">${run.sequence.split('').join(' ')}</b><span>${last.balance} 件</span><span>${last.held} 件</span>
        <span>${tag(issue||'正常',issue?'red':'green')}</span>${icon('circle-play',17)}`,'schedule-row','回放 '+run.sequence);
    }).join('')}
  </div><div class="subtle-note">每个字母首次出现表示读取，第二次出现表示提交。选择任意一行可以回放。</div>`;
}
function reportMeta(r){
  return `<dl class="contract evidence-meta"><dt>候选提交</dt><dd class="mono">${esc(r.commit)}${r.dirty?' · 工作区含修改':''}</dd>
    <dt>运行时间</dt><dd>${new Date(r.at).toLocaleString('zh-CN')}</dd>
    <dt>执行环境</dt><dd>${esc(r.engine)} · ${esc(r.platform)}</dd>
    <dt>检查器</dt><dd class="mono">${esc(r.runner)} ${r.browser?'':'· exit '+r.exitCode}</dd>
    <dt>内容指纹</dt><dd class="mono">${esc(r.fingerprint)}</dd>
    <dt>规则指纹</dt><dd class="mono">${esc(r.inputs?.['spec/rules.json'])}</dd></dl>`;
}
function rawDetails(data,text='原始结果') {
  return `<details class="raw-box"><summary>${icon('chevron-right',15)}${text}</summary><pre>${esc(typeof data==='string'?data:JSON.stringify(data,null,2))}</pre></details>`;
}
function evidenceDialog(id) {
  const r=ruleBy(id), report=validReport(), result=getResult(id);
  if(!report||!result) return modal('规则证据',emptyPanel('clock','当前证据已失效','重新运行检查后查看结果。','verify','运行验证'));
  const state=result.status;
  const behavior=result.test==='capacity'?schedulesTable(report):
    result.test==='payment'?`<div class="case-list">${result.cases?.map(c=>`<div>${checkIcon(c.correct?'pass':'fail',16)}库存 ${c.stock} 件 · 请求 ${c.qty} 件<span>${c.rejected?'非法数量':c.order?.payment==='ready'?'允许支付':'支付关闭'}</span></div>`).join('')||''}</div>`:
    result.test==='boundary'?result.scanned?.map(file=>sourceLink(file)).join('')||'':
    result.test==='cancellation'?`<p>余额轨迹 · ${result.balances?.join(' → ')} 件</p>`:
    result.test==='idempotency'?`<p>凭证数 ${result.receipts} · 余额 ${result.balance} 件 · 冲突检测 ${result.conflict?'成功':'失败'}</p>`:
    result.test==='balance'?`<p>最低余额 ${result.min} 件。余额非负只能约束库存下限，无法排除重复发出成功凭证。</p>`:'';
  return modal('验证证据 · '+esc(id),`
    <div class="block-heading"><h2>${esc(r.title)}</h2>${tag(statusWord(state),statusColor(state),statusIcon(state))}</div>
    <p>${esc(result.message)}</p>
    ${report.browser?'<div class="subtle-note">使用浏览器内存适配器运行，未连接 SQLite。</div>':''}
    ${section('本次观察',behavior)}
    ${section('证据来源',reportMeta(report))}
    ${rawDetails(result,'检查器返回值')}
    ${id==='INV-01'?rawDetails(report.runs,'六组原始执行轨迹'):''}`,
    btn('dialog:rule:'+id,'规则与源码','button ghost')+'<span class="grow"></span>'+
      (id==='INV-01'?btn('dialog:model',icon('flask-conical',15)+'并发模型','button ghost')+btn('replay',icon('play',15)+'回放顺序','button primary-button'):
        btn('dialog:run','完整运行记录','button primary-button')),'medium','file-search');
}
function findRun(key) {return key?latestHistory().find(entry=>entry.key===key):{id:S.rev,report:validReport()};}
function runDialog(key) {
  const source=findRun(key);
  if(!source?.report) return modal('运行记录',emptyPanel('clock','没有当前证据','当前版本还未完成检查。','verify','运行验证'));
  const {id,report:r}=source;
  const currentRun=r.fingerprint===validReport()?.fingerprint&&r.at===validReport()?.at;
  const criteria=r.policyChanges?.length,extra=r.additional,blocked=extra&&!extra.ok;
  return modal('完整运行记录',`<div class="block-heading"><h2>${meta[id].title}</h2>${tag(criteria?'标准待审查':blocked?'回归未通过':r.ok?(r.browser?'浏览器通过':'本地通过'):'合并阻塞',criteria?'orange':r.ok&&!blocked?'green':'red')}</div>
    ${!currentRun?'<div class="inline-notice orange">'+icon('history',16)+'历史记录，仅描述当时的版本和执行环境。</div>':''}
    ${reportMeta(r)}
    <div class="case-list">${r.results.map(item=>`<div>${checkIcon(item.status,16)}<code>${esc(item.id)}</code><span>${esc(item.message)}</span></div>`).join('')}</div>
    ${criteria?'<div class="inline-notice orange">验收标准已变化 · '+esc(r.policyChanges.join('、'))+'</div>':''}
    ${Array.isArray(extra?.rows)?section('当时的回归条件',extra.rows.map(row=>'<div class="recipe-result">'+esc(row.key)+' · '+(row.ok?'通过':'失败')+' · '+esc(resultText(row.actual))+'</div>').join('')):''}
    ${rawDetails(r.inputs,'检查输入与 SHA-256')+rawDetails(r,'完整 JSON 报告')}`,
    btn('export-run',icon('download',16)+'导出报告','button ghost')+'<span class="grow"></span>'+
    (id!==S.rev&&id!=='work'?btn('rev:'+id,'审查此版本'+icon('arrow-right',15),'button primary-button'):btn('close-all','完成','button primary-button')),'medium','terminal');
}
function modelDialog(which) {
  const id=which||(['risk','criteria'].includes(S.rev)?'Stale':'Atomic');
  const m=DATA.models[id];
  const stale=id==='Stale';
  const pinned=S.dialog?.type==='lcProof';
  const changed=!pinned&&Object.keys(m.inputs).some(file=>current().sources['spec/'+file]!==revisions.base.sources['spec/'+file]);
  const compare=['Stale','Atomic'].map(k=>btn((pinned?'lc-proof:':'model:')+k,k==='Stale'?'旧值写回':'原子扣减',k===id?'selected':'')).join('');
  const explanation=stale?'两个请求都读到 1，各自按旧值写回 0。第二个成功凭证出现时违反 NoOversell。':'提交时重新判断余额。先提交的订单拿到最后 1 件，后提交的订单被拒绝。';
  return modal('TLA+ 并发模型',`
    <div class="block-heading"><div class="segmented">${compare}</div>${changed?tag('当前模型待验证','orange','clock-3'):tag(m.status==='fail'?'发现反例':'有限模型通过',m.status==='fail'?'red':'green')}</div>
    ${changed?'<div class="inline-notice orange">'+icon('shield-alert',16)+'工作区的模型或配置与基线不同。以下仅展示基线输出，不能用于当前文件。</div>':''}
    <p>${explanation}</p>
    ${section('模型范围',`<dl class="contract"><dt>模型版本</dt><dd class="mono">main · ${short(revisions.base.commit)} · ${id}.cfg</dd>
      <dt>参与者</dt><dd>请求 A、B 各预占 1 件，初始库存为 1</dd>
      <dt>原子边界</dt><dd>读取和提交分离，提交本身是一个步骤</dd>
      <dt>不包含</dt><dd>网络失败、重试、进程崩溃、多商品和持续补货</dd>
      <dt>执行时间</dt><dd>${new Date(m.at).toLocaleString('zh-CN')} · TLC 2.19</dd>
      <dt>搜索结果</dt><dd>生成 ${m.generated} 个状态，找到 ${m.distinct} 个不同状态。${m.status==='fail'?'遇到反例后停止。':'当前配置的搜索已完成。'}</dd></dl>`)}
    <div class="inline-notice blue">${icon('info',16)}这份结果只适用于所示模型和配置。实现是否符合规则，另由 SQLite 检查。</div>
    ${pinned?lrSource('model','Reservation.tla')+rawDetails(revisions.base.sources['spec/'+id+'.cfg'],id+'.cfg'):
      changed?btn('dialog:diff','对照当前模型与基线'+icon('arrow-right',14),'simple-row'):sourceLink('spec/Reservation.tla',19)+sourceLink('spec/'+id+'.cfg',3)}
    ${rawDetails(m.log,'TLC 原始输出 · exit '+m.code)}
    ${rawDetails({jar:m.jar,inputs:m.inputs},'模型、配置与工具指纹')}`,
    btn('export-model:'+id,icon('download',15)+'导出记录','button ghost')+'<span class="grow"></span>'+
      (live?btn('run-model:'+id,icon(S.modelBusy?'loader-circle':'play',15,S.modelBusy?'spinning':'')+(S.modelBusy?'TLC 运行中':changed?'重跑基线 TLC':'重跑 TLC'),'button primary-button','',S.modelBusy?'disabled':''):
        pinned?'<small class="muted">固定版本 · 已保存记录</small>':btn('dialog:repoInfo','离线记录说明','button ghost')),'medium','flask-conical');
}
function gateDialog() {
  const [label,color,mark,state]=gateState();
  const r=validReport(), v=current(), d=S.dialog;
  const work=S.rev==='work', candidate=!work&&S.rev!=='base';
  const check=d.preflight;
  const command=candidate?'node checks/merge.mjs '+v.branch:'node checks/gate.mjs --base main';
  const reason={
    policy:'候选版本改动了验收条件。即使所有检查通过，仍需单独审查规则和检查器。',
    fail:r?.gaps?.length?'有未映射的源码，无法确认检查范围。':'必需规则未通过。先查看失败证据，修复代码后再验证。',
    'extra-stale':'回归条件或代码版本已变化，请重新运行验证。',
    'extra-fail':'当前版本未通过所有回归条件，需要检查对应场景。',
    stale:'版本已切换。只有绑定当前提交和内容指纹的证据才有效。',
    error:'上一次执行没有返回完整结果，仍然阻止合并。',
    pass:work?'本次检查仅覆盖读取时的工作区。请在提交后再独立预检。':
      candidate?'所有必需检查已通过。下方可从基线重新执行一次合并预检。':'当前是对照基线，未选定待合并的变更。',
    offline:'浏览器检查使用内存库存。请启动本地服务，在 SQLite 中独立重跑。',
    running:'检查完成后可以查看各项结果。'
  }[state];
  const review=S.taskStates[v.fingerprint]?.review;
  const status=d.running?'正在独立预检…':d.error?'预检未完成':check?check.ok?'预检通过 · 未合并':'预检阻塞':'独立预检';
  const result=d.error?'<div class="inline-notice red">'+icon('circle-alert',16)+esc(d.error)+'</div>':
    check?`<pre class="command-line">${esc(check.log)}</pre><div class="subtle-note">${when(check.at)} · exit ${check.code} · 基线与工作区未变更</div>`:'';
  const header=`<div class="block-heading"><h2>${esc(v.branch||'本地工作区')}</h2>${tag(label,color,mark)}</div>`;
  const facts=`<dl class="contract">
    <dt>代码版本</dt><dd class="mono">${versionOf(v)} → main · ${short(revisions.base.commit)}</dd>
    <dt>人工记录</dt><dd>${S.decision[S.rev]?'已采纳方案 · ':''}${review?'已复核影响':'未记录复核'}，不影响检查结果</dd>
    <dt>必需规则</dt><dd>${r&&!S.busy?passed()+' / '+rules.length+' 通过 · '+(r.browser?'浏览器内存':(v.report?.at===r.at?'随附 SQLite 记录':'SQLite 实测')):'尚无当前结果'}</dd>
    ${RB.cases.length?'<dt>本地回归</dt><dd>'+rulesLink()+'</dd>':''}
    <dt>验收标准</dt><dd>${policyChanged()?'已变更 · '+esc(v.policyChanges.join('、')):'与基线一致'}</dd></dl>`;
  const cli=`<p>在 orbit-shop 的干净 main 分支上执行。预检会在临时 Git 副本中验证确切提交，不读取浏览器记录，也不会实际合并。</p>`;
  const note=candidate?cli:'<p>在 orbit-shop 目录检查当前文件。工作区结果不代表新提交已经通过合并预检。</p>';
  const more=section(candidate?status:'本地检查命令',result||note+'<pre class="command-line">'+esc(command)+'</pre>')+
    `<div class="subtle-note">${icon('info',15)}${RB.cases.length?'页面预检会同时运行保存的回归条件。上方仓库命令只执行原有检查。':''}仅限本地演示，未配置远程分支保护。</div>`;
  const runCheck=live&&candidate&&r&&!S.busy&&!extraGate();
  return modal('合并依据',header+'<p>'+reason+'</p>'+facts+more,
    btn(r?'dialog:run':'dialog:diff',r?'查看运行记录':'查看差异','button ghost')+'<span class="grow"></span>'+
    (runCheck?btn('preflight',icon(d.running?'loader-circle':'git-merge',16,d.running?'spinning':'')+(d.running?'预检中…':check?'重新预检':'运行合并预检'),'button primary-button','',d.running?'disabled':''):
      btn(live?'verify':'dialog:repoInfo',live?'运行验证':'本地运行说明','button primary-button','',S.busy?'disabled':'')),'medium','git-merge');
}
async function runPreflight(){
  const dialog=S.dialog,id=S.rev,v=current();
  if(!live||dialog?.type!=='gate'||dialog.running||!validReport()||extraGate()||['work','base'].includes(id))return;
  dialog.running=true;dialog.error='';dialog.preflight=null;renderDialog();
  try {
    const cases=RB.cases;
    const result=await api('preflight',id,{},cases.length?{cases}:undefined);
    if(cases!==RB.cases||(cases.length&&(!validRecipeReport(result.regressions,v,cases,DATA.regressionEngine)||(!result.regressions.ok&&result.ok))))
      throw new Error('预检回归条件或结果不完整，请重试。');
    if(result.candidate!==v.commit||result.base!==revisions.base.commit) throw new Error('预检版本不匹配，请刷新后重试');
    dialog.preflight=result;
  } catch(e){dialog.error=e.message;}
  finally {
    dialog.running=false;
    if(S.dialog===dialog&&S.rev===id)renderDialog();
  }
}
