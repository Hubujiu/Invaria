// A reload must not turn a pending change into a green snapshot. Keep references
// to actual runs in this tab. The CLI never consumes this display state.
function rememberReview() {
  if(S.rev==='work') return;
  try {
    sessionStorage.setItem('invaria-review-'+current().commit,JSON.stringify({
      at:S.busy?null:validReport()?.at||null,
      previous:S.busy&&validReport()?listRun(S.rev,S.report).key:S.previous?.key,
      error:S.error
    }));
  } catch { /* Storage may be disabled for file URLs. */ }
}
function restoreReview(id) {
  if(S.rev!==id&&typeof clearRecipesResult==='function')clearRecipesResult();
  S.rev=id; S.previous=null; S.error='';
  let entry=null;
  try {entry=JSON.parse(sessionStorage.getItem('invaria-review-'+current().commit));} catch {}
  S.report=entry?latestHistory().find(x=>x.id===id&&x.report.at===entry.at&&
    x.report.fingerprint===current().fingerprint&&x.report.commit===current().commit)?.report||null:current().report;
  if(!S.report&&entry) {
    S.previous=entry.previous?findRun(entry.previous)||null:null;
    S.error=entry.error||'';
  }
  S.expanded=new Set([id==='payment'?'payments':'inventory']);
}
function resetReview() {
  stopReplay();
  S.detail=''; S.hidden=false; S.expected=false; S.tab='flow';
  S.scenario=meta[S.rev].scenario; S.activeRule=scenarios[S.scenario].r;
  S.fullscreen=false; S.mobilePanel=false; S.mobileNav=false;
  resetScale();
}
function showPage(page) {
  if(!Object.hasOwn(navigation,page)&&page!=='saleor') return;
  if(S.dialog) closeDialog(true);
  closePop(); stopReplay(); stopTrace(); resetScale();
  S.page=page;
  S.coverage=false;S.regressions=false;
  S.mobileNav=false; S.mobilePanel=false; S.fullscreen=false;
  S.detail='';
  if(page==='review') S.hidden=false;
  if(page==='rules') S.filter='all';
  render();
  if($('.page-scroll')) $('.page-scroll').scrollTop=0;
  syncUrl();
}
function selectRevision(id,initial=false) {
  if(!Object.hasOwn(revisions,id)) return;
  if(S.busy) return toast('正在验证，请等待本次检查结束','clock');
  if(S.dialog) closeDialog(true);
  if(initial||S.rev!==id||id==='work') {
    const last=validReport();
    if(last&&!initial) S.previous=listRun(S.rev,last);
    if(initial) S.previous=null;
    clearRecipesResult();S.rev=id;S.error='';
    S.report=initial?current().report||null:null;
    S.expanded=new Set([id==='payment'?'payments':'inventory']);
    rememberReview();
  }
  S.page='review';resetReview();render();syncUrl();
}
function selectScenario(id) {
  if(!scenarios[id])return;
  if(S.dialog) closeDialog(true);
  stopReplay();resetScale();
  S.scenario=id;S.page='review';S.tab='flow';S.expected=false;
  S.activeRule=scenarios[id].r;S.detail='';S.hidden=false;S.mobilePanel=false;S.mobileNav=false;
  render();syncUrl();
}
function showInspector(detail='') {
  if(S.dialog) closeDialog(true);
  if(S.page!=='review') {S.page='review';S.tab='flow';}
  S.detail=detail;S.mobileNav=false;S.hidden=false;S.mobilePanel=true;S.fullscreen=false;
  if(detail.startsWith('cap:')) S.expanded.add(capabilities[detail.split(':')[1]][0]);
  render();syncUrl();
}
function setTab(tab) {
  if(S.dialog) closeDialog(true);
  stopReplay();resetScale();
  S.page='review'; S.tab=tab; S.detail=''; S.mobilePanel=false; S.mobileNav=false;
  render();syncUrl();
}
async function getWorkspace() {
  if(!live) return openDialog('repoInfo');
  if(S.busy)return;
  try {
    const rev=await api('workspace','work');
    const prior=validReport(), prevId=S.rev;
    revisions.work=rev;
    selectRevision('work');
    if(prior) S.previous=listRun(prevId,prior);
    if(prior&&prior.fingerprint===rev.fingerprint&&prior.commit===rev.commit) S.report=prior;
    render();
    toast('已读取工作区 · '+rev.changed.length+' 个文件有变更');
  } catch (e) {toast(e.message,'circle-alert');}
}
async function refreshWorkspaceIfChanged() {
  if(S.page==='atlas'||isSaleor()||S.rev!=='work'||!live||S.busy||S.dialog||document.hidden||S.polling) return;
  S.polling=true;
  const old=current(), prior=validReport();
  try {
    const data=await api('workspace','work');
    if(S.rev!=='work'||current()!==old||S.busy||S.dialog||validReport()!==prior) return;
    if(old.fingerprint!==data.fingerprint||old.commit!==data.commit||old.branch!==data.branch) {
      stopReplay();clearRecipesResult();revisions.work=data;
      if(prior) S.previous=listRun('work',prior);
      S.report=null;S.error='';S.activeRule='';S.detail='';render();
      toast('本地文件已变化，请重新验证','clock-3');
    }
  } catch {
    if(S.rev==='work'&&!S.busy&&current()===old&&!S.dialog&&!S.error) {
      if(prior) S.previous=listRun('work',prior);
      S.report=null;S.error='无法确认当前工作区版本，请重新读取。';stopReplay();render();
    }
  } finally {S.polling=false;}
}
async function runVerification() {
  if(S.busy) return;
  if(S.dialog) closeDialog(true);
  stopReplay();
  const id=S.rev,r=current(),prior=validReport();
  clearRecipesResult();S.error='';S.busy=true;S.hidden=false;S.detail='';S.activeRule='';S.mobileNav=false;S.fullscreen=false;
  rememberReview();
  if(S.page!=='rules') S.page='review';
  render();
  try {
    let report;
    if(live) report=await api('verify',id,{fingerprint:r.fingerprint});
    else {
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const output=await OFFLINE[id](r.sources,JSON.parse(r.sources['spec/rules.json']));
      report={ ...output, browser:true, at:new Date().toISOString(), engine:'浏览器 · 内存库存',
        runner:'checks/scenarios.mjs',platform:'JavaScript',commit:r.commit,fingerprint:r.fingerprint,
        inputs:r.report.inputs,policyChanges:r.policyChanges,gaps:[],dirty:false,
        ok:!r.policyChanges.length&&output.results.length===rules.length&&output.results.every(x=>x.status==='pass'&&x.count>0) };
    }
    if(!matchesVersion(report,r)) throw new Error('证据与当前版本或必需检查不匹配。');
    await verifyRecipes(id,r);
    if(RB.current)report.additional=RB.current;
    S.report=report; S.previous=null;
    S.activeRule=report.results.find(r=>r.status!=='pass')?.id || (report.policyChanges?.length?'INV-01':'');
    S.history=[listRun(id,report),...S.history].slice(0,20);saveLocal('runs',S.history);
    if(id==='payment')S.scenario='empty';
    S.expected=false;
    if(innerWidth<=810&&S.page==='review') S.mobilePanel=true;
    toast(report.policyChanges.length?'验收标准已改变，仍需独立审查':(live?'SQLite 验证完成':'离线验证完成')+' · '+passed()+' / 6 通过'+(RB.current?' · 回归 '+RB.current.rows.filter(r=>r.ok).length+'/'+RB.cases.length:''),report.ok&&!extraGate()?'check':'shield-alert');
  } catch(e) {
    if(prior) S.previous=listRun(id,prior);
    S.report=null;S.error=e.message;
    toast('检查未完成，继续阻塞','circle-alert');
  } finally {
    S.busy=false;rememberReview();render();syncUrl();
    if(S.dialog?.type==='gate') renderDialog();
  }
}
async function runModel(which) {
  if(S.modelBusy) return;
  S.modelBusy=true;renderDialog();
  try {
    const out=await api('model',which);
    if(!['pass','fail'].includes(out.status)) throw new Error('TLC 没有完整返回结果');
    DATA.models[which]=out; toast(out.status==='pass'?'有限模型检查完成':'TLC 发现超卖反例',out.status==='pass'?'check':'circle-alert');
  } catch(e) {toast(e.message,'circle-alert');}
  finally { S.modelBusy=false; if(['model','lcProof'].includes(S.dialog?.type))renderDialog(); }
}
async function openSaleor(){
  try {
    await unpackIndex();
    goCatalog('overview');
  } catch(e) {toast('快照读取失败 · '+e.message,'circle-alert');}
}
async function showSaleorFile(id,line) {
  const data=S.saleor, file=data.files[id];
  if(!file) return;
  openDialog('ssource',id,line);
  const card=S.dialog;
  if(data.code[file]===undefined && live) {
    try {
      const result=await api('source',id);
      data.code[file]=result.source;
    } catch(e) {card.error=e.message;}
    // Finishing a read may populate the cache, but never reopen a dismissed
    // card or overwrite the user's newer destination.
    delete card.scroll;
    if(S.dialog===card) renderDialog();
  }
}
function goToFile(id) {
  if(S.dialog) closeDialog(true);
  S.page='saleor';S.saleorMode='files';S.mobileNav=false;
  S.saleorFile=+id;S.saleorModule=ownerOf(S.saleor.files[id]);S.saleorQuery='';S.saleorLimit=24;S.hotFiles=false;
  render();
  $('.page-scroll').scrollTop=0;
  if(innerWidth<950) $('#file-detail').scrollIntoView({block:'start'});
  syncUrl();
}
function pickModule(key) {
  if(S.dialog)closeDialog(true);
  S.saleorMode='files';S.saleorModule=key;
  S.saleorLimit=24;S.saleorQuery='';S.hotFiles=false;S.mobileNav=false;
  const defaultFile=key==='all'||key==='warehouse'?'saleor/warehouse/management.py':
    key==='checkout'?'saleor/checkout/complete_checkout.py':'saleor/'+key+'/models.py';
  S.saleorFile=S.saleor.keys.get(defaultFile)??fileIds().find(i=>S.saleor.sizes[i]>0)??fileIds()[0];
  render();$('.page-scroll').scrollTop=0;syncUrl();
}
let restoringUrl=false;
function syncUrl(method='push'){
  if(restoringUrl||S.page==='atlas')return;
  let hash=isSaleor()?catalogHash():'#'+S.page+'/'+S.rev+(S.page==='review'?'/'+S.tab+'/'+S.scenario:'');
  if(S.page==='rules'&&S.regressions)hash+='/regressions';
  if(S.page==='rules'&&S.coverage)hash='#lab';
  if(location.hash===hash||(!location.hash&&hash==='#saleor/overview'))return;
  const current=location.hash.split('/'),next=hash.split('/');
  const sameSection=current[0]===next[0]&&current[1]===next[1];
  const replace=method==='replace'||(sameSection&&['path','file','route'].includes(current[1]));
  history[replace?'replaceState':'pushState'](null,'',location.pathname+location.search+hash);
}
async function navigateHash(){
  if(S.busy){syncUrl('replace');return;}
  restoringUrl=true;
  try{
    const [page,revision,tab,scenario,depth,group]=location.hash.split('!')[0].slice(1).split('/');
    stopTrace();stopReplay();S.coverage=false;S.regressions=false;S.mobileNav=false;S.fullscreen=false;S.mobilePanel=false;S.detail='';
    if(page==='atlas'||page==='formal'){ S.page='atlas'; Atlas.render(); return; }
    if(page==='lab')return openCoverage();
    if(!page||page==='saleor'||!Object.hasOwn(navigation,page)){
      await unpackIndex();S.page='saleor';
      if(revision==='route'&&S.saleor.files[+tab])return openRoute(+tab,+scenario,+depth,group);
      if(revision==='file'&&tab&&S.saleor.files[+tab]){
        goToFile(+tab);
        if(scenario==='all'){S.saleorModule='all';render();}
        return;
      }
      if(revision==='files'||revision==='file')return pickModule('all');
      setCatalog(revision==='route'?'modules':revision,tab,scenario,depth);
    }else{
      if(revision==='work'&&live){await getWorkspace();if(page==='rules'&&tab==='regressions'&&S.rev==='work')openRecipes();return;}
      restoreReview(Object.hasOwn(revisions,revision)&&revision!=='work'?revision:'risk');
      S.page=page;S.regressions=page==='rules'&&tab==='regressions';
      S.scenario=Object.hasOwn(scenarios,scenario)?scenario:meta[S.rev].scenario;
      S.tab=['flow','impact','tasks'].includes(tab)?tab:'flow';
      S.activeRule=S.report?.results.find(x=>x.status!=='pass')?.id||'';
    }
    render();$('.page-scroll')?.scrollTo(0,0);focusCatalog();
  }finally{restoringUrl=false;restoreInspector(location.hash.split('!')[1]);}
}

async function dispatch(action,target) {
  const [a,x,y]=action.split(':');
  if(a!=='pop')closePop();
  if(a.startsWith('lc-'))return lcDispatch(action);
  if(a==='recipes'||a.startsWith('recipe-'))return recipeAction(a,x);
  switch(a){
    case 'pop':return openPop(x,target);
    case 'dialog':return openDialog(x,y);
    case 'close':return closeInspector();
    case 'close-all':case 'outside':return closeInspector(true);
    case 'atlas':case 'formal':location.hash='#'+a;return;
    case 'home':case 'reset':return isSaleor()?goCatalog('overview'):showPage('overview');
    case 'go':return showPage(x);
    case 'nav':S.mobileNav=!S.mobileNav;S.mobilePanel=false;break;
    case 'collapse':S.collapsed=!S.collapsed;break;
    case 'toggle-gate':showInspector('');$('.inspector-scroll')?.scrollTo(0,0);return;
    case 'tree':S.expanded.has(x)?S.expanded.delete(x):S.expanded.add(x);break;
    case 'fold-tree':S.expanded.clear();break;
    case 'cap':case 'order':case 'task':return showInspector(a+':'+x);
    case 'detail-back':return showInspector();
    case 'hide-panel':S.mobilePanel=false;S.detail='';break;
    case 'inspector':S.hidden=!S.hidden;S.mobilePanel=false;break;
    case 'rule':{
      const summary=target.classList.contains('graph-conclusion');
      S.activeRule=S.activeRule===x&&!summary?'':x;
      if(summary){S.fullscreen=false;S.mobilePanel=true;S.detail='';S.hidden=false;}
      break;
    }
    case 'tab':return setTab(x);
    case 'scenario':return selectScenario(x);
    case 'mode':S.expected=x==='expected';S.detail='';break;
    case 'zoom':
      if(x==='plus')S.zoom=Math.min(2.1,S.zoom+.1);
      else if(x==='minus')S.zoom=Math.max(.5,S.zoom-.1);
      else resetScale();
      syncGraphSize();return;
    case 'fullscreen':S.fullscreen=!S.fullscreen;S.mobilePanel=false;resetScale();break;
    case 'replay':if(S.dialog)closeDialog(true);S.page='review';return startReplay(x===undefined?undefined:+x);
    case 'replay-demo':
      if(S.busy)return;
      selectRevision('risk',true);return startReplay();
    case 'replay-close':stopReplay();resetScale();break;
    case 'sequence':return startReplay(+x);
    case 'play':return playReplay();
    case 'prev-step':return setStep(S.replay.step-1);
    case 'next-step':return setStep(S.replay.step+1);
    case 'step':return setStep(+x);
    case 'rev':return selectRevision(x);
    case 'workspace':return getWorkspace();
    case 'preflight':return runPreflight();
    case 'coverage':return openCoverage();
    case 'trial-qty':qtyTrial=+x;break;
    case 'expand-trial':expandedTrial=!expandedTrial;break;
    case 'rerun-trial':return rerunTrial();
    case 'export-trial':return download('orbit-ord-02-experiment.json',DATA.coverage);
    case 'trial-patch':return download('orbit-ord-02-cancellation.patch',DATA.coverage.extension+'\n','text/x-diff');
    case 'patch':return download('orbit-atomic-reserve.patch',revisions.fixed.patch+'\n','text/x-diff');
    case 'verify':return runVerification();
    case 'map':S.mapModule=x;break;
    case 'mark-review':{
      const key=current().fingerprint,tasks=S.taskStates[key]??={};
      tasks.review=!tasks.review; saveLocal('tasks',S.taskStates);
      toast('复核记录已更新，验证结果保持不变');break;
    }
    case 'source':return openDialog('source',x,+y||0);
    case 'copy-source':return copyText(current().sources[S.dialog.arg]);
    case 'filter':S.filter=x;break;
    case 'history':return openDialog('run',action.slice(8));
    case 'export-run':{
      const {report}=findRun(S.dialog.arg);return download('orbit-'+short(report.commit)+'-report.json',report);
    }
    case 'export-history':return download('orbit-history.json',latestHistory());
    case 'export-model':return download('TLC-'+x+'.json',DATA.models[x]);
    case 'run-model':return runModel(x);
    case 'model':return openDialog('model',x,0,true);
    case 'orbit-full':openDialog('diff');S.dialog.mode=x;return renderDialog();
    case 'diffmode':S.dialog.mode=x;S.dialog.scroll=0;return renderDialog();
    case 'decide':
      S.decision[S.rev]=Date.now();saveLocal('decision',S.decision);renderDialog();
      return toast('已记录方案，合并状态保持不变','bookmark');
    case 'apply':
      if(S.busy)return;
      S.decision[S.rev]=Date.now();saveLocal('decision',S.decision);
      selectRevision(x);return toast('已切换候选提交，请为当前版本重新验证','git-branch');
    case 'open-saleor':return openSaleor();
    case 'cell':case 'preset':
      if(S.dialog)closeDialog(true);
      quantities=[+x,+y];
      $('#quantity-board').innerHTML=quantityBoard();return;
    case 'adjust':
      quantities[x]=Math.min(6,Math.max(0,quantities[x]+Number(y)));
      $('#quantity-board').innerHTML=quantityBoard();
      if(S.keyboard)$$('#quantity-board button').find(b=>b.dataset.act===action)?.focus();
      return;
    case 'export-case':return download('saleor-19876.json',caseInfo());
    case 'sstep':
      if(S.dialog)closeDialog(true);
      S.saleorMode='path';S.saleorStep=+x;render();syncUrl();
      if(innerWidth<=950) $('.guide-right')?.scrollIntoView({block:'start'});
      return;
    case 'smod':return pickModule(x);
    case 'sfile':return goToFile(x);
    case 'route':return openRoute(+x,y?+y:null);
    case 'route-depth':return openRoute(S.route.target,S.route.pick[S.route.group],+x,S.route.group);
    case 'route-group':
      S.route.group=x;S.route.query='';S.route.limit=28;
      break;
    case 'pick-route':{
      const p=S.route;p.pick[p.group]=+x;
      $$('.route-list .file-row').forEach(b=>b.classList.toggle('selected',b===target));
      $('.route-view').innerHTML=readRoute();
      if(innerWidth<=950) $('.route-view').scrollIntoView({block:'start'});
      syncUrl();return;
    }
    case 'more-routes':{
      const at=$('.route-list').scrollTop;S.route.limit+=40;
      $('#route-options').innerHTML=routeList();$('.route-list').scrollTop=at;return;
    }
    case 'copy-route':return copyText(location.href);
    case 'handoff':return download('saleor-'+filename(S.saleor.files[S.route.target])+'-handoff.md',handoffMarkdown(S.saleor,S.route),'text/markdown;charset=utf-8');
    case 'pick-file':{
      S.saleorFile=+x;
      $$('.file-row').forEach(b=>b.classList.toggle('selected',b===target));
      $('#file-detail').innerHTML=saleorFileDetail();
      if(innerWidth<=950)$('#file-detail').scrollIntoView({block:'start'});
      syncUrl();return;
    }
    case 'more-files':{
      S.saleorLimit+=40;
      const y=$('.index-list').scrollTop;
      $('#file-list').innerHTML=listFilesHtml();
      $('.index-list').scrollTop=y;return;
    }
    case 'show-sfile':return showSaleorFile(+x,+y);
    default:return dispatchCatalog(action,target);
  }
  render();syncUrl();
}
document.addEventListener('click',event=>{
  if(S.page==='atlas')return;
  const t=event.target.closest('[data-act]');
  if(!t) {if(!event.target.closest('.menu-card'))closePop();return;}
  if(t.dataset.act==='outside'&&event.target!==t) return;
  if(t.disabled) return;
  dispatch(t.dataset.act,t).catch(error=>{console.error(error);toast(error.message,'circle-alert');});
});
document.addEventListener('input',e=>{
  const {id,value}=e.target;
  filterCatalog(id,value);
  if(id==='scrub')setStep(+value);
  if(id==='quick-search') {
    S.search=value;S.searchIndex=0;$('#search-results').innerHTML=searchResults();$('#search-results').scrollTop=0;
  }
  if(id==='route-filter') {
    S.route.query=value;S.route.limit=28;$('#route-options').innerHTML=routeList();
  }
  if(id==='file-filter'||id==='test-only'){
    if(id==='file-filter')S.saleorQuery=value;
    else S.hotFiles=e.target.checked;
    S.saleorLimit=24;
    $('#file-list').innerHTML=listFilesHtml();
    const ids=fileIds();
    if(!ids.includes(S.saleorFile)){
      S.saleorFile=ids[0]??null;
      $('#file-detail').innerHTML=saleorFileDetail();
      $('.file-row')?.classList.add('selected');
    }
  }
});
document.addEventListener('keydown',e=>{
  S.keyboard=true;
  if(e.isComposing||S.page==='atlas')return;
  if(e.key==='Escape') {
    if(S.popup) closePop();
    else if(S.dialog)closeInspector();
    else if(LC.timer)lcPause();
    else if(S.mobileNav||S.mobilePanel||S.fullscreen){S.mobileNav=false;S.mobilePanel=false;S.fullscreen=false;render();}
    else if(S.replay){stopReplay();render();}
    else if(S.detail) {S.detail='';render();}
    return;
  }
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){
    e.preventDefault();
    if(S.dialog?.type==='search')closeDialog();else openDialog('search');
    return;
  }
  if(S.popup&&['ArrowUp','ArrowDown'].includes(e.key)) {
    e.preventDefault(); const items=$$('.menu-card button');
    let i=items.indexOf(document.activeElement);
    i=i<0?0:(i+(e.key==='ArrowUp'?-1:1)+items.length)%items.length;items[i]?.focus();return;
  }
  if(S.dialog) {
    if(e.key==='Tab'){
      const focus=$$('.dialog button:not([disabled]), .dialog a, .dialog input, .dialog summary, .dialog select, .dialog textarea').filter(n=>n.offsetWidth);
      const i=focus.indexOf(document.activeElement);
      if(e.shiftKey&&i<=0){e.preventDefault();focus.at(-1)?.focus();}
      else if(!e.shiftKey&&i===focus.length-1){e.preventDefault();focus[0]?.focus();}
    }
    if(S.dialog.type==='search'&&['ArrowUp','ArrowDown','Enter'].includes(e.key)&&e.target.id==='quick-search'){
      e.preventDefault();const hits=$$('.search-hit');if(!hits.length)return;
      if(e.key==='Enter') {hits[S.searchIndex].click();return;}
      S.searchIndex=(S.searchIndex+(e.key==='ArrowUp'?-1:1)+hits.length)%hits.length;
      hits.forEach((n,i)=>n.classList.toggle('selected',i===S.searchIndex));
      hits[S.searchIndex].scrollIntoView({block:'nearest'});
    }
    return;
  }
  if(e.target.matches('input,textarea,select'))return;
  if(isLensPage()&&['ArrowRight','ArrowLeft'].includes(e.key)&&!e.altKey&&!e.metaKey&&!e.ctrlKey){
    e.preventDefault();lcAdvance(LC.index+(e.key==='ArrowRight'?1:-1));return;
  }
  if(isSaleor()&&$('.race-figure')&&['ArrowRight','ArrowLeft'].includes(e.key)){
    e.preventDefault();stopTrace();setTraceFrame(B.frame+(e.key==='ArrowRight'?1:-1));return;
  }
  if(S.replay&&['ArrowRight','ArrowLeft',' '].includes(e.key)){
    e.preventDefault();
    if(e.key===' ')playReplay();else setStep(S.replay.step+(e.key==='ArrowLeft'?-1:1));
  }
});
let panStart=null;
document.addEventListener('pointerdown',e=>{
  S.keyboard=false;
  if(!e.target.closest('.diagram-space')||e.target.closest('button')||e.button!==0) return;
  const area=$('.diagram-space');area.setPointerCapture(e.pointerId);
  panStart={x:e.clientX-S.pan.x,y:e.clientY-S.pan.y};
});
document.addEventListener('pointermove',e=>{
  if(!panStart)return;
  const box=$('.diagram-space');
  if(!box)return;
  const clamp=(v,limit)=>Math.min(limit,Math.max(-limit,v));
  S.pan={x:clamp(e.clientX-panStart.x,box.clientWidth*.8),y:clamp(e.clientY-panStart.y,box.clientHeight*.8)};
  syncGraphSize();
});
for(const name of ['pointerup','pointercancel','lostpointercapture'])document.addEventListener(name,()=>panStart=null);
let narrowGraph=innerWidth<=520;
addEventListener('resize',()=>{
  closePop();
  if(innerWidth<=1050&&S.collapsed){S.collapsed=false;render();}
  setPanelAccess();
  if(narrowGraph!==(innerWidth<=520)){
    narrowGraph=innerWidth<=520;
    if(S.page==='review'&&!S.replay) render();
  }
  syncGraphSize();
});
addEventListener('hashchange',event=>{
  if(inspectorChange(event))return;
  lcStop();stopReplay();closeDialog(true);navigateHash();
});
document.addEventListener('visibilitychange',refreshWorkspaceIfChanged);
if(live)setInterval(refreshWorkspaceIfChanged,7000);
if(!location.hash&&$('meta[name=invaria-start]')?.content==='stock')
  history.replaceState(null,'','#saleor/lens/stock/'+lcDefaultVersion);
navigateHash().catch(e=>{console.error(e);S.page='overview';render();toast('无法打开该视图','circle-alert');});
