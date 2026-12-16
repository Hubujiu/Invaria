// Saved cases contain numbers and scenario keys only. A new browser session
// must re-run them before they can contribute to the current gate.
function savedRecipes(){
  try{return normalizeRecipes(readLocal('recipes',[]));}catch{return [];}
}
const RB={cases:savedRecipes(),current:null,previous:null,reference:null,busy:false,
  error:'',changed:false,editing:-1,input:{scenario:'cancel',stock:3,qty:2}};
function currentRecipes(){
  return validRecipeReport(RB.current,current(),RB.cases,DATA.regressionEngine)&&
    !!RB.current.browser===!live?RB.current:null;
}
function extraGate(){
  if(!RB.cases.length)return;
  const report=currentRecipes();
  if(!report)return ['回归待验证','orange','clock-3','extra-stale'];
  if(!report.ok)return ['回归未通过','red','circle-x','extra-fail'];
}
function clearRecipesResult(){
  if(RB.current)RB.previous=RB.current;
  RB.current=null;RB.error='';
}
function recipeSummary(){
  if(!RB.cases.length)return '未添加';
  const r=currentRecipes();
  if(S.busy)return '运行中';
  return r?r.rows.filter(row=>row.ok).length+' / '+RB.cases.length+' 通过':
    (RB.previous||RB.changed?'结果已过期，需重跑':'待验证')+' · '+RB.cases.length+' 条';
}
function rulesLink(){
  return btn('recipes',icon('history',15)+'回归条件'+(RB.cases.length?' · '+recipeSummary():''),'text-link');
}
function storeRecipes(values){
  const cases=normalizeRecipes(values);
  clearRecipesResult();RB.reference=null;RB.changed=true;
  RB.cases=cases;RB.editing=-1;
  saveLocal('recipes',cases);
  if(JSON.stringify(savedRecipes())!==JSON.stringify(cases))toast('浏览器无法持久保存，请导出条件','circle-alert');
}
function openRecipes(){
  if(S.dialog)closeDialog(true);
  stopReplay();stopTrace();S.page='rules';S.coverage=false;S.regressions=true;
  S.mobileNav=false;S.fullscreen=false;
  render();syncUrl();$('.page-scroll')?.scrollTo(0,0);
}
async function checkRecipes(id,v,cases){
  let report;
  if(live){
    report=await api('regressions',id,{fingerprint:v.fingerprint,commit:v.commit},{cases});
  }else{
    const output=await OFFLINE[id](v.sources,[],cases);
    report={...output,commit:v.commit,fingerprint:v.fingerprint,engineHash:DATA.regressionEngine,
      id,at:new Date().toISOString(),engine:'浏览器 · 内存库存',browser:true};
  }
  if(!validRecipeReport(report,v,cases,DATA.regressionEngine))throw new Error('回归条件、执行器版本或源码不匹配，请刷新重试。');
  return report;
}
async function verifyRecipes(id,v){
  const cases=RB.cases;
  clearRecipesResult();
  if(!cases.length)return;
  const result=await checkRecipes(id,v,cases);
  if(RB.cases!==cases||current()!==v||S.rev!==id)throw new Error('执行期间版本或回归条件已变化。');
  RB.current=result;RB.changed=false;
}
async function checkKnownFailure(){
  if(!live||S.busy||RB.busy||!RB.cases.length)return;
  const cases=RB.cases;
  RB.busy=true;RB.error='';RB.reference=null;render();
  try{
    const ref=await checkRecipes('partial',DATA.coverage.snapshots.broken.evidence,cases);
    if(cases===RB.cases)RB.reference=ref;
  }catch(error){RB.error=error.message;}
  finally{RB.busy=false;if(S.page==='rules'&&S.regressions)render();}
}
async function recipeAction(action,x){
  if(action==='recipes')return openRecipes();
  if(S.busy||RB.busy)return toast('正在验证，请等本次运行结束','clock');
  try{
    if(action==='recipe-version'){
      if(!Object.hasOwn(revisions,x)||x==='work')return;
      if(x!==S.rev){
        const last=validReport();S.previous=last?listRun(S.rev,last):S.previous;
        S.rev=x;S.report=null;S.error='';S.scenario=meta[x].scenario;S.activeRule=scenarios[S.scenario].r;
        clearRecipesResult();rememberReview();syncUrl();
      }
    }else if(action==='recipe-trial'){
      const rule={scenario:'cancel',stock:3,qty:qtyTrial};
      if(!RB.cases.some(v=>recipeKey(v)===recipeKey(rule)))storeRecipes([...RB.cases,rule]);
      RB.input=rule;openRecipes();
      if(live)await checkKnownFailure();
      return;
    }else if(action==='recipe-reference')return checkKnownFailure();
    else if(action==='recipe-import')return $('#recipe-file').click();
    else if(action==='recipe-export')return download('orbit-regressions.json',regressionFile(RB.cases));
    else if(action==='recipe-evidence'){
      if(currentRecipes())download('orbit-'+short(current().commit)+'-result.json',{...regressionFile(RB.cases),report:currentRecipes(),reference:RB.reference});
      return;
    }else if(action==='recipe-defaults'){
      const all=[...RB.cases,...DATA.defaultRecipes];
      storeRecipes([...new Map(all.map(c=>[recipeKey(c),c])).values()]);
    }else if(action==='recipe-remove'){
      storeRecipes(RB.cases.filter((_,i)=>i!==+x));
    }else if(action==='recipe-edit'){
      RB.input=RB.cases[+x];RB.editing=+x;
    }else if(action==='recipe-cancel'){
      RB.editing=-1;
    }else if(action==='recipe-save'){
      const form=$('.recipe-form');if(!form.reportValidity())return;
      const draft={scenario:$('#recipe-scenario').value,stock:$('#recipe-stock').valueAsNumber,qty:$('#recipe-qty').valueAsNumber};
      const cases=RB.cases.slice();cases[RB.editing<0?cases.length:RB.editing]=draft;
      storeRecipes(cases);RB.input=draft;
    }else return;
    RB.error='';render();
    if(action==='recipe-edit')$('#recipe-scenario')?.focus();
  }catch(e){toast(e.message,'circle-alert');}
}
document.addEventListener('change',async e=>{
  if(e.target.id!=='recipe-file')return;
  const file=e.target.files[0],before=RB.cases;e.target.value='';
  if(!file)return;
  try{
    if(file.size>512*1024)throw new Error('条件文件不得大于 512 KiB。');
    const cases=readRecipeFile(JSON.parse(await file.text()));
    if(S.busy||RB.busy||before!==RB.cases)throw new Error('当前条件已变化，请重试。');
    const merged=new Map([...before,...cases].map(r=>[recipeKey(r),r]));
    storeRecipes([...merged.values()]);render();toast('已合入回归条件，请重新运行验证');
  }catch(error){toast(error instanceof SyntaxError?'请选择有效的 JSON 文件':error.message,'circle-alert');}
});
function receiptText(s){
  return ({'pending / ready':'待支付 · 可支付','out_of_stock / blocked':'缺货 · 禁止支付','out_of_stock / ready':'缺货 · 可支付',
    released:'已退回',ignored:'忽略重复取消'})[s]||s;
}
function resultText(v){
  return '库存 '+v.balances.join(' → ')+'，共预占 '+v.held+' 件。'+v.outputs.map(receiptText).join(' → ');
}
function recipeCard(c,i){
  const report=currentRecipes();
  const row=report?.rows[i],ref=RB.reference?.rows[i],state=S.busy?'running':row?row.ok?'pass':'fail':RB.previous?'stale':'idle';
  const previous=RB.previous?.rows.find(r=>r.key===recipeKey(c));
  const output=(title,d,style='')=>`<div class="recipe-result ${style}"><b>${title}</b> ${esc(resultText(d))}</div>`;
  const cap=({cancel:'cancel',race:'reserve',retry:'reserve',submit:'authorize'})[c.scenario];
  return `<section class="page-card recipe-block">
    <div class="block-heading"><h3>${i+1}. ${regressionLabels[c.scenario]} · 库存 ${c.stock} 件 · ${c.scenario==='race'?'每单':''}购买 ${c.qty} 件</h3>
      <span class="grow"></span>${tag(statusWord(state),statusColor(state),statusIcon(state))}
      ${ib('recipe-edit:'+i,'pencil','编辑条件 '+(i+1))}${ib('recipe-remove:'+i,'x','移除条件 '+(i+1))}</div>
    ${output('预期',recipeOracle(c))}
    ${previous?output('上次 · '+short(RB.previous.commit),previous.actual):''}
    ${row?output('本次 · '+short(report.commit),row.actual,row.ok?'good':'bad'):''}
    ${ref?output('漏退版 · '+short(RB.reference.commit),ref.actual,ref.ok?'good':'bad'):''}
    ${btn('cap:'+cap,'查看当前实现'+icon('arrow-right',14),'text-link')}
  </section>`;
}
function recipesPage(){
  const disabled=S.busy||RB.busy?'disabled':'',c=RB.input,r=currentRecipes();
  const title=pageHeader('回归条件','在当前浏览器保存条件，随每次验证重跑。导出后可交给接手人或在命令行复用。',
    btn('go:rules',icon('arrow-left',14)+'规则库','button ghost')+
    btn('dialog:gate','查看合并依据','button ghost')+
    btn('verify',icon('play',15)+(S.busy?'验证中…':'运行验证'),'button primary-button','',disabled));
  return `<div class="page-scroll"><div class="page-wrap">${title}
    <div class="tool-row"><div class="segmented">${['base','risk','fixed','payment','criteria'].map(k=>btn('recipe-version:'+k,meta[k].key,S.rev===k?'selected':'','',disabled)).join('')}</div>
      <span class="grow"></span><span class="table-info">${esc(current().branch)} · ${versionOf(current())}</span></div>
    <form class="page-card recipe-form">
      <label>业务场景<select id="recipe-scenario">${noteOptions(regressionLabels,c.scenario)}</select></label>
      <label>初始库存<input id="recipe-stock" type="number" required min="0" max="999" step="1" value="${c.stock}"></label>
      <label>每单数量<input id="recipe-qty" type="number" required min="1" max="999" step="1" value="${c.qty}"></label>
      ${RB.editing>=0?btn('recipe-cancel','取消','button ghost'):''}
      ${btn('recipe-save',RB.editing>=0?'更新条件':'保存条件','button ghost','',disabled)}
    </form>
    <div class="map-caption">${icon('info',15)} 并发场景按 A 读、B 读、A 写、B 写执行。取消场景连续取消两次。每个场景独立初始化库存。</div>
    <div class="tool-row">${btn('recipe-defaults','加入 4 条典型条件','text-link','',disabled)}
    ${btn('recipe-import','导入条件','text-link','',disabled)}<input type="file" id="recipe-file" accept=".json,application/json" hidden>
    ${RB.cases.length?btn('recipe-export','导出条件','text-link')+(live?btn('recipe-reference',RB.busy?'复现中…':'对照历史漏退版本','text-link','',disabled):''):''}
    ${r?btn('recipe-evidence','导出本次证据','text-link'):''}
    <span class="grow"></span>${tag(recipeSummary(),r?r.ok?'green':'red':'neutral')}</div>
    ${RB.error||S.error?'<div class="inline-notice red">'+esc(RB.error||S.error)+'</div>':''}
    ${RB.cases.map(recipeCard).join('')||emptyPanel('history','还没有回归条件','添加一组库存与购买数量，下次改动会自动带上这些检查。')}
    <div class="map-caption">${r?esc(r.engine)+' · '+when(r.at)+' · 源码 '+short(r.fingerprint)+' · 检查器 '+short(r.engineHash)+'。 ':''}这些条件影响本页面的检查和本地预检。仓库自带的六项检查单独保留。</div>
  </div></div>`;
}
