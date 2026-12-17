const routesForCatalog=['overview','entities','example','standards','impact','chains','reviews','modules','proofs','path','change','chain','review','files','route','lens'];
function catalogHash(){
  const mode=S.saleorMode;
  if(mode==='lens')return lcHash();
  if(mode==='review'&&incoming?.source==='entity'&&incoming.review?.id===B.review)return '#saleor/example/product-name/'+B.node;
  if(mode==='impact')return '#saleor/impact/'+B.impactId;
  if(mode==='route')return routeUrl();
  if(mode==='files')return '#saleor/file/'+(S.saleorFile??'')+(S.saleorModule==='all'?'/all':'');
  if(mode==='change')return '#saleor/change/'+B.matrixChain;
  if(mode==='path')return '#saleor/path/'+S.saleorStep;
  if(mode==='entities')return '#saleor/entities/'+lensPosition();
  if(mode==='standards')return '#saleor/standards/'+lens.rule;
  if(mode==='chain')return '#saleor/chain/'+B.chain+'/'+B.node+lensPosition();
  if(mode==='review')return '#saleor/review/'+B.review+'/'+B.chain+'/'+B.node;
  if(mode==='reviews'&&B.group)return '#saleor/reviews/'+B.group;
  return '#saleor/'+mode;
}
function setCatalog(mode,x,y,z){
  if(!routesForCatalog.includes(mode))mode='overview';
  lcStop();
  stopTrace();
  S.page='saleor';S.mobileNav=false;S.mobilePanel=false;S.fullscreen=false;
  S.saleorMode=mode;
  if(mode==='lens')lcSet(x,y,z);
  B.context=false;B.mobile=false;B.side='both';B.patch=0;B.sample=0;
  B.frame=DATA.cartModel.Snapshot.trace.length-1;
  if(mode==='example'){
    if(x!=='product-name')return setCatalog('reviews');
    if(incoming&&incoming.source!=='entity')return setCatalog('impact',short(incoming.fingerprint));
    if(!incoming)openNameExample();
    if(!incoming.review)return setCatalog('impact',short(incoming.fingerprint));
    return setCatalog('review',incoming.review.id,'publish',y);
  }
  if(mode==='impact')B.impactId=/^[a-f0-9]{7}$/.test(x)?x:'';
  if(mode==='chain'){
    const c=getChain(x)||projectChains[0];
    B.chain=c.id; B.node=c.steps.includes(y)?y:c.steps[0];openLens(z);
  }
  if(mode==='entities'){
    const [entity,view,focus]=(x||'Product').split('~');
    setEntityFocus(entity,view,focus,'');lens.finder='';lens.tableFilter='all';
  }
  if(mode==='standards'){
    lens.rule=['runs','rules','coverage'].includes(x)?x:'runs';
  }
  if(mode==='review'){
    if(x?.startsWith('draft-')&&!getAudit(x))return setCatalog('impact',x.slice(6));
    const r=getAudit(x)||auditCases[0];
    const p=r.impacts.find(t=>t.chain===(y||r.primary))||r.impacts.find(t=>t.chain===r.primary)||r.impacts[0];
    B.review=r.id;B.chain=p.chain;B.node=changeAt(p,z)?.id||auditNode(r,p).id;
  }
  if(mode==='change')B.matrixChain=x==='draftCheck'?x:'draft';
  if(mode==='path')S.saleorStep=saleorPath[+x]?+x:0;
  if(mode==='reviews'){B.group=getChain(x)?.id||'';B.category='all';B.auditQuery='';}
  if(mode==='chains'){B.term='';B.actor='all';}
  if(mode==='modules')B.openModule=null;
  if(mode==='overview')B.map='business';
}
function goCatalog(mode,x,y,z){
  if(S.dialog)closeDialog(true);
  stopReplay();
  setCatalog(mode,x,y,z);render();syncUrl();
  $('.page-scroll')?.scrollTo(0,0);
  if(S.keyboard)$('main h1')?.setAttribute('tabindex','-1');
  focusCatalog();
}
function focusCatalog(open=false){
  if(isLensPage())return lcFocus();
  const mobile=window.matchMedia('(max-width: 850px)').matches;
  if(mobile&&(open||S.saleorMode==='chain'&&lens.tab==='race')){
    const el=$('.node-insight');
    el?.scrollIntoView({block:'start'});
    const hit=$('.st-lane.current');
    if(hit&&hit.getBoundingClientRect().bottom>innerHeight-10)hit.scrollIntoView({block:'center'});
    if(S.keyboard)el?.focus({preventScroll:true});
  }else if(!mobile){
    const picked=$('.match-body .picked')||$('.match-body .scope-active .d-group-head');
    const wrap=$('.match-body');
    if(picked&&wrap){
      const rect=picked.getBoundingClientRect(),frame=wrap.getBoundingClientRect();
      if(rect.top<frame.top+4||rect.bottom>frame.bottom-4){
        const target=wrap.scrollTop+rect.top-frame.top-frame.height/2+rect.height/2;
        const end=wrap.scrollHeight-wrap.clientHeight;
        wrap.scrollTop=wrap.classList.contains('fl-scroll')&&end-target<96?end:target;
      }
    }
  }
}
function updateFocus(id){
  stopTrace();B.node=id;B.patch=0;B.sample=0;
  if(S.saleorMode==='chain')openLens(lens.tab,true);
  const scroll=$('.match-body')?.scrollTop;
  render();syncUrl('replace');
  if($('.match-body'))$('.match-body').scrollTop=scroll||0;
  focusCatalog(true);
}
function filterCatalog(id,value){
  if(id==='lr-field-search'&&S.dialog?.type==='lcOrm'){
    S.dialog.query=value;
    $('#lr-field-results').innerHTML=withOrmFocus(S.dialog.arg,()=>{
      lens.searchField=value;return fieldRows();
    });
    return;
  }
  if(id==='lint-query')$('#lint-results').innerHTML=ruleResults(value);
  if(id==='entity-search'){lens.finder=value;$('#entity-results').innerHTML=entityRows();}
  if(id==='field-search'){lens.searchField=value;$('#field-results').innerHTML=fieldRows();}
  if(id==='chain-search'){B.term=value;$('#chain-list').innerHTML=chainListing();}
  if(id==='audit-search'){B.auditQuery=value;$('#audit-list').innerHTML=auditListing();}
}
function togglePin(id){
  if(!getChain(id))return;
  const exists=B.saved.includes(id);
  B.saved=exists?B.saved.filter(c=>c!==id):[id,...B.saved];
  saveLocal('savedChains',B.saved);
  toast(exists?'已取消固定':'已固定在侧栏','bookmark');
  render();
}
function dispatchCatalog(action,target){
  const [a,x,y,z]=action.split(':');
  if(a.startsWith('dm-'))return dispatchDomain(a,x,y,z);
  if(a.startsWith('flow-'))return dispatchFlow(a,x,y);
  const r=getAudit(B.review);
  switch(a){
    case 'saleor-mode':return goCatalog(x,x==='change'?B.chain:y);
    case 'chain':return goCatalog('chain',x,y,z);
    case 'audit':return goCatalog('review',x,y,z);
    case 'chain-audits':return goCatalog('reviews',x);
    case 'map-mode':B.map=x;break;
    case 'actor':B.actor=x;break;
    case 'pin-chain':return togglePin(x);
    case 'module-family':B.openModule=B.openModule===+x?null:+x;break;
    case 'clear-filters':B.auditQuery=B.term=B.group='';B.actor=B.category='all';break;
    case 'category':B.category=x;break;
    case 'focus-node':return updateFocus(x);
    case 'chain-back':$('.match-paper')?.scrollIntoView({block:'start'});$('.match-body .picked')?.focus({preventScroll:true});return;
    case 'audit-side':{
      B.side=x;
      const p=r.impacts.find(i=>i.chain===B.chain);
      if(x!=='both'&&!changeAt(p,B.node)?.[x]){
        const d=changeAt(p,B.node);
        const pair=d.pair||B.node;
        if(changeAt(p,pair)?.[x])B.node=pair;
      }
      break;
    }
    case 'full-context':B.context=!B.context;break;
    case 'patch-tab':B.patch=+x;return refreshInsight();
    case 'sample':B.sample=+x;return refreshInsight();
    case 'all-files':return openDialog('patches',r.id,+x||0);
    case 'dialog-patch':S.dialog.line=+x;S.dialog.scroll=0;return renderDialog();
    case 'copy-patch':return copyText(getAudit(S.dialog.arg).record.files[S.dialog.line].patch);
    case 'audit-export':return exportAudit(getAudit(x));
    case 'proof-run':return runCartModel(x);
    case 'trace-frame':stopTrace();return setTraceFrame(+x);
    case 'trace-play':return playTrace();
    case 'proof-export':return download('invaria-cart-tlc.json',DATA.cartModel);
    case 'chain-export':return exportChain(getChain(x));
    default:return dispatchIntake(a,x);
  }
  const scroll=$('.match-body')?.scrollTop;
  render();syncUrl('replace');
  if($('.match-body'))$('.match-body').scrollTop=scroll||0;
  focusCatalog();
}
function refreshInsight(){
  const aside=$('.node-insight'),scroll=aside.scrollTop;
  const focused=document.activeElement?.dataset?.act;
  aside.innerHTML=reviewInsight(currentReviewView());aside.scrollTop=scroll;
  if(focused)$$('[data-act]',aside).find(b=>b.dataset.act===focused)?.focus({preventScroll:true});
}
function exportChain(c) {
  const data=S.saleor;
  const lines=['# Saleor · '+c.title,'',c.summary,'','版本 `'+data.rev+'`','','业务步骤按源码标注。条件与分支只覆盖本次收录的范围。',''];
  const graph=DATA.businessFlows[c.id];
  const ix=businessGraph(c);
  lines.push('## 业务分支','');
  for(const edge of graph.edges){
    const n=ix.nodes.get(edge.to),ref=n.refs[0];
    lines.push('- '+ix.nodes.get(edge.from).label+' → '+n.label+' · '+edge.when+(edge.kind==='loop'?'（回到前面的节点）':'')+' · '+edge.signal+
      ' · [来源]('+saleorURL(data.keys.get(ref.file),ref.line)+')');
  }
  if(c.id==='checkout'){
    for(const [title,report] of [['普通库存',DATA.branchProof],['入口、支付与预购',DATA.checkoutExits]]){
      lines.push('','## '+title+'实测 · '+report.cases.length+' 次请求','',report.scope,'',report.method,'');
      for(const v of report.cases){
        const r=v.response;
        lines.push('- '+checkoutPathLabel(v)+' · '+v.title+' · '+v.summary+
          ' · HTTP '+r.status+' · order='+(r.order?v.entry?'原订单':'新订单':'null')+' · confirmationNeeded='+r.confirmationNeeded+
          ' · errors=['+r.errors.map(e=>e.code).join(', ')+']');
      }
    }
  }
  lines.push('');
  c.steps.forEach((id,i)=>{
    const node=businessSteps[id],url=saleorURL(data.keys.get(node.file),node.line);
    lines.push('## '+(i+1)+'. '+node.label,'',...Object.entries(fieldTitles).filter(([k])=>node[k]).map(([k,v])=>'- '+v+' · '+node[k]),
      '- ['+node.file+'#L'+node.line+']('+url+')','');
  });
  const lineRef=(file,n)=>'['+file+'#L'+n+']('+saleorURL(data.keys.get(file),n)+')';
  lines.push('## 请求与实体','');
  for(const e of domain.entryPoints[c.id])lines.push('- '+(e.op?'POST /graphql/ · '+e.op:e.kind+' · '+e.call)+' · '+e.description);
  for(const id of c.steps){
    lines.push('','### '+businessSteps[id].label,'');
    for(const {entity,fields} of domain.fieldLinks[id]){
      const model=schemaOf(entity);
      lines.push('- '+entity+' → '+model.table+' · '+fields.join('、'));
      for(const name of fields){
        const f=model.fields.find(f=>f.name===name),cl=domainClass(f.owner);
        if(!cl?.file||!f.line)continue;
        lines.push('  - '+name+' · '+fieldSummary(f,entity)+' · '+lineRef(cl.file,f.line));
      }
    }
    const check=qualityMap.chains[c.id].steps[id];
    lines.push('','本步验证 · '+check.summary,'');
    for(const k of check.tests){
      const t=qualityMap.tests[k],res=testRuns.cases[k];
      lines.push('- '+t.title+' · '+(statusName[res?.status]||'未知')+' · '+lineRef(t.file,t.line));
    }
    if(check.gap)lines.push('','未覆盖 · '+check.gap);
  }
  lines.push('','## 事务与锁','',DATA.transactions[c.id].summary,'');
  for(const path of DATA.transactions[c.id].paths){
    lines.push('### '+path.title,'',path.summary,'');
    for(const g of path.groups){
      lines.push('- '+sqlGroupName[g.kind]+' · '+g.title+' · '+g.detail+' '+lineRef(g.source[0].file,g.source[0].line));
      for(const lock of g.locks)lines.push('  - '+lock.title+' · '+lock.detail+' '+lineRef(lock.source[0].file,lock.source[0].line));
    }
  }
  lines.push('','测试记录对应 '+testRuns.at+' 的固定版本，未验证其他提交。','');
  const records=byChain(c.id);
  if(records.length)lines.push('## 关联变更','',...records.map(r=>'- '+auditNumber(r)+' '+r.title+' · '+r.evidence+' · '+r.record.head));
  download('saleor-'+c.id+'.md',lines.join('\n'),'text/markdown;charset=utf-8');
}
function exportAudit(r){
  const payload={project:DATA.project.id,catalogRevision:DATA.project.pin,review:r,generatedAt:new Date().toISOString(),
    note:'业务定位为人工标注，比较由稳定节点标识计算。仅列出已映射链路。绿色表示修改后，不表示验证通过。'};
  if(r.atParent||r.edits.rematch)payload.models=DATA.cartModel;
  if(r.record.head===DATA.saleorCase.commit)payload.sqlEvidence=DATA.saleorCase;
  download('saleor-'+(r.record.pr||r.id)+'-review.json',payload);
}
