const dialogStack=[];
let focusBefore=null;
function openDialog(type,arg='',line=0,replace=false) {
  closePop();
  lcPause();
  const expanded=!!S.dialog?.expanded&&(type==='source'||!!inspectorKey({type,arg,line}));
  const destination=inspectorKey({type,arg,line,expanded});
  if(destination&&destination===inspectorKey(S.dialog))return;
  // A search for the field already underneath it has no new URL or history
  // entry. Resume that card, including its scroll, focus and expanded state.
  const parent=dialogStack.at(-1);
  if(destination&&S.dialog?.type==='search'&&parent&&
     inspectorKey({...parent,expanded:false})===inspectorKey({type,arg,line}))return closeDialog();
  if(S.replay) {stopReplay(false);updateReplay();}
  if(!S.dialog) focusBefore=document.activeElement;
  else if(!replace) {
    captureInspector();
    dialogStack.push(S.dialog);
  }
  S.dialog={type,arg,line,expanded};
  if(restoringInspector&&destination)S.dialog.navigationDepth=history.state?.inspector?.depth||0;
  if(B.timer){stopTrace();setTraceFrame(B.frame);}
  if(type==='search') {S.search=''; S.searchIndex=0;}
  renderDialog();
  inspectorUrl();
}
function closeDialog(all=false) {
  closePop();
  if(all) dialogStack.length=0;
  S.dialog=dialogStack.pop()||null;
  if(S.dialog) renderDialog();
  else {
    $('#overlay').innerHTML='';
    $('#root').inert=false;
    if(focusBefore?.isConnected) focusBefore.focus({preventScroll:true});
  }
}
function modal(title,body,actions='',size='',i='',context='') {
  const full=S.dialog?.expanded,hasLink=typeof inspectorKey==='function'&&inspectorKey(S.dialog);
  return `<div class="veil ${full?'lr-full':''}" data-act="outside">
    <section class="dialog ${size}" role="dialog" aria-modal="true" aria-labelledby="dialogTitle" tabindex="-1">
      <div class="dialog-heading">
        ${dialogStack.length||full||S.dialog?.navigationDepth>1?ib('close','arrow-left','返回上一层'):i?icon(i,20):''}
        <h2 id="dialogTitle">${title}</h2><span class="grow"></span>
        ${hasLink?ib('copy-route','link-2','复制此位置链接'):''}
        ${hasLink||size.includes('code-dialog')?ib('lc-expand',full?'minimize-2':'maximize-2',full?'还原弹窗':'放大到整页'):''}
        ${ib('close-all','x','关闭')}
      </div>
      ${context}
      <div class="dialog-body">${body}</div>
      ${actions?`<footer class="dialog-foot">${actions}</footer>`:''}
    </section>
  </div>`;
}
function renderDialog() {
  const {type,arg,line}=S.dialog;
  const views={
    lcRef:lcEntityDialog,lcCode:lcCodeDialog,lcOrm:lcOrmDialog,lcVirtual:virtualDialog,lcProof:modelDialog,
    diff:diffDialog, fix:fixDialog, next:nextDialog, guide:guideDialog,
    repoInfo:repoInfoDialog, model:modelDialog, rule:ruleDialog,
    evidence:evidenceDialog, run:runDialog, files:filesDialog, impact:impactDialog,
    source:sourceDialog, ssource:saleorSourceDialog, search:searchDialog, patches:reviewPatchesDialog, proof:proofDialog, legend:legendDialog,
    saleorDiff:saleorDiffDialog, saleorEvidence:saleorEvidenceDialog, saleorImpact:saleorImpactDialog, gate:gateDialog,
    trialCode:trialCodeDialog,trialLog:trialLogDialog,
    auxiliary:auxiliaryDialog,summary:scopeSummaryDialog,links:linksDialog,intake:intakeDialog,importRaw:importRawDialog,note:importNoteDialog
  };
  $('#root').inert=true;
  $('#overlay').innerHTML=views[type](arg,line);
  const node=$('.dialog');
  if(!node) return;
  if(type==='search') $('#quick-search').focus();
  else node.focus({preventScroll:true});
  const body=$('.dialog-body');
  if(S.dialog.details)$$('details',body).forEach((el,i)=>{if(i<S.dialog.details.length)el.open=S.dialog.details[i];});
  if(S.dialog.scroll!=null) {
    body.scrollTop=S.dialog.scroll;
    body.scrollLeft=S.dialog.left||0;
    if(S.dialog.active)focusInspector(S.dialog.active,node);
  } else if(['source','ssource','lcCode'].includes(type) && line>1) {
    const target=$('.code-line.marked',body);
    if(target) body.scrollTop+=target.getBoundingClientRect().top-body.getBoundingClientRect().top-body.clientHeight*.34;
  } else if(type==='lcRef'||type==='lcVirtual'){
    const hit=$('.lr-hit',body);
    if(hit&&hit.getBoundingClientRect().bottom>body.getBoundingClientRect().bottom)
      body.scrollTop=hit.getBoundingClientRect().top-body.getBoundingClientRect().top-body.clientHeight*.28;
  }
}
function codeLines(source,focus=0,radius=-1,firstLine=1,lastLine=Infinity) {
  const lines=String(source||'').split('\n');
  const start=radius<0?firstLine-1:Math.max(focus-1-radius,0);
  const end=radius<0?Math.min(lastLine,lines.length):Math.min(focus+radius,lines.length);
  return `<div class="code-lines">${lines.slice(start,end).map((line,i)=>{
    const n=i+1+start;
    return `<div class="code-line ${n===focus?'marked':''}"><span>${n}</span><code>${highlight(line)||' '}</code></div>`;
  }).join('')}</div>`;
}
function diffHtml(diff) {
  if(!diff) return emptyPanel('git-compare','没有可比较的代码差异','当前内容与选定的提交一致。');
  return diff.split(/^diff --git /m).filter(Boolean).map(chunk=>{
    const [head,...lines]=chunk.trimEnd().split('\n');
    const file=head.split(' b/').at(-1);
    let a=0,b=0;
    const rows=lines.filter(l=>!/^(index |new file mode|deleted file mode|--- |\+\+\+ )/.test(l)).map(line=>{
      const hunk=/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if(hunk) { a=+hunk[1];b=+hunk[2];return `<div class="diff-hunk">${esc(line)}</div>`; }
      const add=line[0]==='+',del=line[0]==='-';
      return `<div class="diff-line ${add?'added':del?'removed':''}"><span>${add?'':a++}</span><span>${del?'':b++}</span><i>${add?'+':del?'−':' '}</i><code>${esc(line.slice(1))}</code></div>`;
    }).join('');
    return `<div class="diff-box"><div class="file-bar">${icon('file-code-2',16)}<code>${esc(file)}</code></div><div class="diff-body">${rows}</div></div>`;
  }).join('');
}
function sourceDialog(file,line) {
  const source=current().sources[file];
  const body=source===undefined?emptyPanel('file-search','未找到该文件','请检查当前版本的文件索引。'):
    `<div class="source-shell">${codeLines(source,+line)}</div>`;
  const actions=`<span class="source-version mono">${icon('git-commit-horizontal',16)} ${short(current().commit)}${current().clean?'':'*'} · ${(source||'').split('\n').length} 行</span>
    <span class="grow"></span>${btn('copy-source',icon('copy',15)+'复制源码','button ghost')}${changedPath(file)?btn('dialog:diff','查看差异','button primary-button'):''}`;
  return modal(esc(file),body,actions,'wide code-dialog','file-code');
}
function saleorSourceDialog(id,line) {
  const file=S.saleor.files[id], source=S.saleor.code[file];
  const excerpt=source?.length>100000;
  const body=source!==undefined?`<div class="source-shell">${codeLines(source,+line||(excerpt?1:0),excerpt?100:-1)}</div>`:
    live&&!S.dialog.error?emptyPanel('file-code','正在读取源码','从本机固定版本加载文件…'):
    emptyPanel('file-code','未内嵌该文件全文',S.dialog.error||'离线版本内嵌了导览相关的源码，其余文件可打开 GitHub 固定版本。');
  const actions=`<span class="source-version mono">${short(S.saleor.rev)} ${excerpt?'· 选取前后 100 行 ':''}${line?'· L'+line:''}</span><span class="grow"></span>
    ${btn('sfile:'+id,icon('network',15)+'查看依赖','button ghost')}
    <a class="button primary-button" target="_blank" rel="noopener noreferrer" href="${esc(saleorURL(id,line))}">GitHub ${icon('external-link',15)}</a>`;
  return modal(esc(file),body,actions,'wide code-dialog','file-code',lrSourceLinks(file,+line));
}
function diffDialog() {
  const r=current();
  const parent=r.parent&&S.dialog.mode==='parent';
  const old=parent?revisions[r.parent]:revisions.base;
  const body=`<div class="compare-head">
    <span class="mono">${short(old.commit)}</span>${icon('arrow-right',15)}<span class="mono">${versionOf(r)}</span>
    ${!parent?summaryDelta():''}<span class="grow"></span>
    ${r.parent&&r.parent!=='base'?`<div class="segmented">${btn('diffmode:base','与基线比较',parent?'':'selected')}${btn('diffmode:parent','与上次比较',parent?'selected':'')}</div>`:''}
  </div>
  <div class="change-summary"><h3>${S.rev==='work'&&!r.clean?'尚未提交的工作区修改':esc(r.subject)}</h3><p>${meta[S.rev].desc}</p></div>
  ${policyChanged()?`<div class="inline-notice orange">${icon('shield-alert',17)}业务规约或检查器发生变更。未经单独审查，不能使用这些结果放行。</div>`:''}
  ${diffHtml(parent?r.patch:r.diff)}
  ${r.changed.filter(f=>f.untracked).map(f=>'<p>新增未跟踪文件 · '+esc(f.path)+'</p>').join('')}`;
  const actions=btn('tab:impact',icon('network',15)+'影响分析','button ghost')+'<span class="grow"></span>'+
    (['risk','payment','criteria'].includes(S.rev)?btn('dialog:fix','查看修复方案'+icon('arrow-right',15),'button primary-button'):btn('verify','运行验证','button primary-button'));
  return modal('代码差异',body,actions,'wide','git-compare');
}

function fixDialog() {
  const payment=S.rev==='payment', criteria=S.rev==='criteria';
  const saved=S.decision[S.rev];
  const target=payment?'fixed':criteria?'risk':'fixed';
  const reverse=patch=>patch.split('\n').map(line=>{
    if(line.startsWith('+++')||line.startsWith('---')) return line;
    if(line.startsWith('@@')) return line.replace(/@@ -(\S+) \+(\S+)/,'@@ -$2 +$1');
    return line.startsWith('+')?'-'+line.slice(1):line.startsWith('-')?'+'+line.slice(1):line;
  }).join('\n');
  const intro=payment?'只允许已成功预占的订单付款':criteria?'恢复对成功总量的检查':'让数据库在写入时判断库存';
  const before=payment?'任何未取消的订单都能付款，缺货订单也会被放行。':criteria?'两笔订单都成功也可能留下零余额，新规则不会发现超卖。':'先查到 1 件，再按旧值写成 0。两笔订单都可能被记为成功。';
  const after=payment?'只为待支付的订单开放支付。':criteria?'恢复原规则和断言。恢复标准后，原有超卖缺陷仍需修复。':'只有当前余额足够时才能扣减。受影响的行数为 0 时，拒绝该请求。';
  const patch=payment||criteria?reverse(current().patch):revisions.fixed.patch;
  return modal('修复方案',`<div class="fix-intro">${tile('wrench','purple',21)}<div><h2>${intro}</h2><p>${esc(current().branch)} → ${revisions[target].branch}</p></div></div>
    <div class="before-after"><div><b>当前行为</b><p>${before}</p></div><div><b>修改后预期</b><p>${after}</p></div></div>
    ${diffHtml(patch)}
    ${!payment&&!criteria?`<div class="sql-detail">${sourceLink(pathFor('inventory/sqlite'),39,'查看实际的条件扣减 SQL')}</div>`:''}
    <div class="subtle-note">${icon('info',16)}切换到真实的 Git 提交 ${short(revisions[target].commit)}。工作区文件与分支保持不动，当前验证证据将过期。</div>`,
    btn('decide',icon(saved?'check':'bookmark',15)+(saved?'已采纳方案':'仅采纳方案'),'button ghost','',saved?'disabled':'')+
    (S.rev==='risk'?btn('patch',icon('download',15)+'下载补丁','button ghost'):'')+
    '<span class="grow"></span>'+btn('apply:'+target,(criteria?'恢复原始规则':'应用修复')+icon('arrow-right',15),'button primary-button'),'wide','wrench');
}
function nextDialog() {
  return modal('继续审查下一次变更',`<p>切换后会保留上次结果作为历史记录。请检查新版本能否继续满足原有承诺。</p>
    <div class="choice-list">${['payment','criteria','risk','fixed','base'].filter(k=>k!==S.rev).map(k=>
      btn('rev:'+k,tile(k==='payment'?'credit-card':k==='criteria'?'shield-alert':'git-branch',k==='criteria'?'orange':'purple',18)+
        '<span class="pair"><strong>'+meta[k].title+'</strong><small>'+esc(revisions[k].branch)+' · '+short(revisions[k].commit)+'</small></span>'+icon('chevron-right',16),'choice-row')).join('')}</div>`,
    btn('close','返回审查','button ghost'),'','git-branch');
}
function filesDialog() {
  const names=Object.keys(current().sources);
  const groups={};
  for(const file of names) (groups[file.includes('/')?file.split('/').slice(0,-1).join('/'):'根目录']??=[]).push(file);
  return modal('仓库文件',`<div class="dialog-sub">orbit-shop · ${short(current().commit)} · ${names.length} 个文件</div>
    ${Object.entries(groups).map(([key,files])=>`<div class="source-group"><h4>${icon('folder-open',15)}${esc(key)}</h4>
      ${files.map(file=>sourceLink(file,0,filename(file)+(changedPath(file)?'  ·  已修改':''))).join('')}</div>`).join('')}`,
    btn('dialog:search',icon('search',16)+'快速查找','button ghost'),'','folder-tree');
}
function impactDialog() {
  return modal('为什么这些模块受影响？',`<p>业务依赖按输入与输出建立。以下关系来自示例仓库的公开接口与实现位置，外部服务没有纳入演示。</p>
    <div class="impact-list">
      ${[
        ['shopping-bag','blue','订单申请库存预占','订单只调用库存的公开接口。预占是否成功，决定订单进入待支付还是缺货状态。','orders/checkout',4],
        ['package','purple','库存记录成功凭证','同一商品可能被多个请求读取，凭证总量必须等于实际扣减数。','inventory/reserve',5],
        ['credit-card','teal','支付依赖订单状态','错误的预占成功会打开支付入口。调整准入条件也可能让缺货订单直接进入支付。','payments/authorize',3]
      ].map(([i,c,h,p,f,line])=>`<div>${tile(i,c,19)}<div><h3>${h}</h3><p>${p}</p>${sourceLink(pathFor(f),line)}</div></div>`).join('')}
    </div>`,btn('go:rules','查看全部规则'+icon('arrow-right',16),'button primary-button'),'','network');
}
