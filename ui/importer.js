// Imported text lives only in this tab. Nothing from an imported patch is sent
// to the loopback service or interpolated into an action, executable or URL.
let incoming=null,readingPatch=false;
function intakeDialog(){
  return modal('定位新变更',`<div class="intake">
      <p>按 Saleor 快照 <code>${short(DATA.project.pin)}</code> 的源码位置查找相关链路。只读取文本，不应用补丁或执行代码。</p>
      <div class="intake-picks">
      ${live?btn('import-local',tile('folder-git-2','purple',18)+'<span class="pair"><strong>读取本地工作区</strong><small>与固定快照对比</small></span>','intake-choice'):''}
      ${btn('import-file',tile('file-diff','blue',18)+'<span class="pair"><strong>打开补丁文件</strong><small>.patch / .diff · 4 MiB 以内</small></span>','intake-choice')}
      <input id="patch-input" type="file" accept=".patch,.diff,.txt,text/plain" hidden></div>
      <label for="paste-patch">或粘贴 Git diff</label><textarea id="paste-patch" autocomplete="off" spellcheck="false" placeholder="diff --git a/saleor/… b/saleor/…"></textarea>
      <div id="intake-note" role="status">内容只在此标签页中处理，刷新后清除。${incoming?'新补丁将替换上次定位，请先导出需要的记录。':''}</div>
      ${btn('import-entity',icon('database',15)+'查看示例补丁 · 调整商品名称长度'+icon('arrow-right',14),'action-path')}
      <details class="guide-detail"><summary>从已收录提交读取原始补丁</summary>
      <div class="intake-samples">${auditCases.filter(r=>r.record.pr).map(r=>btn('import-git:'+r.id,'<span>'+auditNumber(r)+'</span>'+esc(r.title)+icon('chevron-right',14),'intake-sample')).join('')}</div></details>
    </div>`,btn('close','取消','button ghost')+btn('import-paste',icon('scan-search',15)+'分析文本','button primary-button'),'medium','git-compare');
}
function patchMessage(text,error=false){
  const e=$('#intake-note');if(e){e.textContent=text;e.classList.toggle('warn',error);}
}
async function loadPatch(source,arg){
  if(readingPatch)return;
  readingPatch=true;
  const active=S.dialog;
  const buttons=$$('.intake button,.dialog-foot [data-act="import-paste"]');
  try{
    buttons.forEach(b=>b.disabled=true);
    let label='粘贴的 Git 差异',patch='',untracked=[],gitId=null,fingerprint,base=DATA.project.pin;
    if(source==='local'){
      patchMessage('正在读取 Saleor 已跟踪文件的差异…');
      const data=await api('saleor-diff','tracked');
      if(data.base!==base)throw new Error('服务版本与当前快照不同，请刷新。');
      ({patch,untracked,fingerprint}=data);
      label='Saleor 本地工作区';
      if(!patch&&!untracked.length){
        if(S.dialog===active)patchMessage('已读取工作区。相对 '+short(base)+' 没有变化，也没有未跟踪文件。');
        return;
      }
    }else if(source==='file'){
      if(!arg)return;
      if(arg.size>4*1024*1024)throw new Error('补丁超过 4 MiB，请先按目录拆分。');
      label=arg.name;patch=await arg.text();
    }else if(source==='entity'){
      label='示例补丁 · 调整商品名称长度';patch=DATA.fieldExample;
    }else if(source==='git'){
      const r=getAudit(arg);gitId=r.id;
      label=auditNumber(r)+' · '+r.title;
      patch=r.record.files.map(f=>f.patch).join('');
    }else patch=$('#paste-patch').value;
    if(!patch.trim()&&!untracked.length)throw new Error('请粘贴补丁，或从文件和仓库中读取。');
    patch=patch.replaceAll('\r\n','\n');
    const files=withUntracked(patch?parseUnifiedPatch(patch):[],untracked);
    const result=linkDomainPatch(DATA.project,S.saleor,DATA,files,mapPatch(DATA.project,S.saleor,files));
    if(!gitId&&patch&&!untracked.length)gitId=auditCases.find(r=>r.record.pr&&r.record.files.map(f=>f.patch).join('')===patch)?.id||null;
    if(!fingerprint){
      const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(patch));
      fingerprint=Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
    }
    if(active!==S.dialog)return;
    const notes=incoming?.fingerprint===fingerprint?incoming.notes:{};
    incoming={label,fingerprint,source,gitId,files,result,notes,at:new Date().toISOString(),
      selected:Math.max(0,result.items.findIndex(item=>item.basis==='statement')),range:'all',focus:0,limit:35};
    updatePatchNotes(incoming,notes);refreshSuggestions(incoming);
    goCatalog('impact',short(fingerprint));
  }catch(e){if(active===S.dialog)patchMessage(e.message,true);}
  finally{readingPatch=false;buttons.forEach(b=>b.disabled=false);}
}
function importPage(){
  if(!incoming||B.impactId!==short(incoming.fingerprint))return pageFrame(
    crumbs(['reviews','变更审查'],'新变更')+`<div class="panel-paper">${emptyPanel('file-diff','请重新读取补丁','补丁与人工说明只在当前标签页保留，刷新后请重新读取。','dialog:intake','定位新变更')}</div>`);
  const {label,files,result,gitId,fingerprint}=incoming;
  const noteCount=Object.keys(incoming.notes).length,auxiliary=Object.values(incoming.notes).filter(n=>n.kind==='support').length;
  const subtitle=`${esc(label)} · ${files.length} 个文件，${result.items.length} 个片段，关联 ${incoming.review?.impacts.length||0} 条链路（含候选）`;
  return pageFrame(crumbs(['reviews','变更审查'],'变更定位')+heading('变更定位',subtitle,
    btn('dialog:intake',icon('file-diff',15)+'重新读取','button ghost')+btn('attach-notes',icon('book-open',15)+'载入说明','button ghost')+btn('export-impact',icon('download',15)+'导出记录','button ghost')+btn('project-impact',icon('workflow',15)+(incoming.review?'链路对照':'审查汇总'),'button primary-button')+'<input hidden type="file" id="impact-notes" accept=".json,application/json">')+
    `<div class="intake-legend"><span>${icon('git-commit-horizontal',15)} 快照 ${short(result.pin)}</span>
      <span>${icon('scan-search',15)} 差异指纹 ${short(fingerprint)}</span>
      <span>人工说明 ${noteCount} / ${result.items.length}${auxiliary?' · 辅助改动 '+auxiliary:''}</span>${patchEvidenceTag()} ${btn('dialog:links',icon('network',14)+'文件关联 · '+knownLinks.length,'text-link')}
      ${btn('handoff-impact',icon('download',14)+'导出交接单','text-link')}
      ${gitId?btn('audit:'+gitId,'查看人工整理的审查'+icon('arrow-up-right',14),'text-link'):''}</div>
      <div class="compare-grid import-grid"><section class="panel-paper intake-paper">
        <div class="intake-filter">${menuTabs([['all','全部 '+result.items.length],['statement','语句 '+result.direct],['function','同函数 '+result.possible],...(result.reference?[['reference','关联定义 '+result.reference]]:[]),['unknown','未定位 '+result.unknown]],incoming.range,'intake-filter','匹配范围')}</div>
        <div class="incoming-list">${intakeItems()}</div>
        <div class="scope-copy">按固定版本的语句、定义和已标注的关系定位。未匹配的片段仍需检查。</div>
      </section>
      <aside class="node-insight panel-paper" tabindex="-1" aria-label="片段详情">${impactDetail()}</aside></div>`,'detail-pg');
}
const confidenceTag=basis=>basis==='reference'?tag('关联定义','purple'):basis==='statement'?tag('语句变化','orange'):basis==='function'?tag('同一函数','blue'):tag('待定位','neutral');
function intakeItems(){
  const a=incoming;
  const subset=a.result.items.map((item,index)=>({item,index})).filter(({item})=>a.range==='all'||item.basis===a.range);
  return subset.slice(0,a.limit).map(({item:t,index:i})=>{
    const hit=t.hits[0],note=a.notes[i];
    const loc=note?.kind==='support'?supportTypes[note.category]:note?getChain(note.chain).title+' · '+businessSteps[note.id].label:hit?
      getChain(hit.chain).title+' · '+businessSteps[hit.id].label+(t.hits.length>1?' 等 '+t.hits.length+' 处':''):t.links?.[0]?.title||t.scope;
    return btn('incoming-item:'+i,`<span class="incoming-row-name">${confidenceTag(t.basis)}<strong>${esc(filename(t.path))}</strong><small>${t.from!==undefined?'L'+t.from+' → '+t.to:''}</small></span>
      <span>${note?icon('pencil',13):''}${esc(loc)}</span>`,'incoming-row '+(a.selected===i?'picked':''),'','aria-pressed="'+(a.selected===i)+'"');
  }).join('')+(subset.length>a.limit?btn('intake-more','再显示 '+Math.min(40,subset.length-a.limit)+' 个片段','button full soft'):'')||
    emptyPanel('scan-search','没有此类片段','请切回全部片段。','intake-filter:all','查看全部');
}
function impactDetail(){
  const a=incoming,entry=a.result.items[a.selected];
  if(!entry)return '';
  const {hits,path,basis,fileIndex,hunkIndex}=entry;
  const file=a.files[fileIndex];
  const hit=hits[a.focus]||hits[0],note=a.notes[a.selected];
  const c=hit&&getChain(hit.chain);
  const location=hit?`<div class="intake-matches">${hits.map((ref,i)=>btn('import-hit:'+i,getChain(ref.chain).title+' · 第 '+ref.step+' 步',a.focus===i?'on':'','','aria-pressed="'+(a.focus===i)+'"')).join('')}</div>
      <div class="local-steps">${c.steps.slice(Math.max(0,hit.step-2),hit.step+1).map(id=>btn('chain:'+c.id+':'+id,businessSteps[id].label,id===hit.id?'main-hit '+basis:'')).join(icon('arrow-right',14))}</div>
      <div class="impact-source">${btn('show-sfile:'+S.saleor.keys.get(entry.side==='before'?file.old:file.next)+':'+hit.line,icon('code-xml',15)+'<span>'+esc(hit.symbol)+' · L'+hit.line+'</span>','text-link')}
      <span>${entry.side==='before'?'修改前':'修改后'}与快照此处一致</span></div>`:'';
  const hunk=file.hunks[hunkIndex];
  const diff=hunk?`<div class="patch-paper"><div class="patch-file">${icon('file-diff',15)}<code>${esc(hunk.header)}</code></div>
     ${compactPatch({patch:'diff --git a/fragment b/fragment\n'+hunk.text},'')}</div>`:'';
  return `<div class="insight-pad">
    <div class="insight-position">${btn('import-back',icon('arrow-left',14)+'片段列表','back-graph')}片段 ${a.selected+1} / ${a.result.items.length}<i class="grow"></i>${confidenceTag(basis)}</div>
    <h2 class="impact-path">${esc(path)}</h2><p class="why-change">${esc(impactReason(entry))}</p>${location}
    ${note?.kind==='support'?`<div class="manual-note"><span>${icon('pencil',15)}人工归类 · ${supportTypes[note.category]}</span>${esc(note.reason)}</div>`:note?`<div class="manual-note"><span>${icon('pencil',15)}人工说明 · ${noteTypes[note.kind||'modify']} · ${getChain(note.chain).title} / ${businessSteps[note.id].label}</span>${note.label?'<strong>'+esc(note.label)+'</strong>':''}${effectPair('',note.before,note.after)}${rememberLinkButton(entry,note)}</div>`:''}
    ${linkedImpactPanel(entry)}${diff}
    <div class="intake-tools">${file.patch?btn('import-raw',icon('expand',14)+'完整文件差异','text-link'):''}
    ${S.saleor.keys.has(path)?btn('sfile:'+S.saleor.keys.get(path),icon('network',15)+'文件与依赖','text-link'):''}
    ${btn('dialog:auxiliary',note?.kind==='support'?'编辑归类':'归为辅助改动','text-link')}
    ${btn('import-note',icon('pencil',15)+(note&&note.kind!=='support'?'编辑说明':'补充业务说明'),'button ghost')}</div>
    ${note?'':suggestionPanel()}
  </div>`;
}

function noteOptions(obj,current){
  return Object.entries(obj).map(([id,title])=>`<option value="${esc(id)}" ${id===current?'selected':''}>${esc(title)}</option>`).join('');
}
function noteExtra(kind,key,n={}){
  const [chain,id]=key.split(':'),c=getChain(chain);
  const sharing=projectChains.filter(link=>link.steps.includes(id));
  const shared=['modify','policy','branch'].includes(kind)&&sharing.length>1?
    `<label><input type="checkbox" id="note-shared" ${n.shared?'checked':''}> 同步到共享此步骤的 ${sharing.length} 条链路（${sharing.map(c=>c.title).join('、')}）</label>`:'';
  if(kind==='modify'){
    const fields={...fieldTitles};delete fields.rule;
    return `<label>改变了什么<select id="note-field">${noteOptions(fields,n.field||'implementation')}</select></label>`+shared;
  }
  const label=['add','replace'].includes(kind)?`<label>新步骤名称<input id="note-label" type="text" required maxlength="60" autocomplete="off" value="${esc(n.label)}"></label>`:'';
  const target=kind==='move'&&c?`<label>以哪个步骤为基准<select id="note-target" required>${noteOptions(Object.fromEntries(c.steps.filter(k=>k!==id).map(k=>[k,businessSteps[k].label])),n.target)}</select></label>`:'';
  const side=['move','add'].includes(kind)?`<label>插入位置<select id="note-side">${noteOptions({before:'在该步骤之前',after:'在该步骤之后'},n.side||'after')}</select></label>`:'';
  return label+target+side+shared;
}
function importNoteDialog(){
  const a=incoming,t=a.result.items[a.selected],existing=a.notes[a.selected],note=existing?.kind==='support'?null:existing,hit=t.hits[a.focus]||{};
  const groups=projectChains.map(c=>`<optgroup label="${c.title}">${c.steps.map((id,i)=>
    `<option value="${c.id}:${id}" ${(note||hit).chain===c.id&&(note||hit).id===id?'selected':''}>${c.title} · ${i+1}. ${businessSteps[id].label}</option>`).join('')}</optgroup>`).join('');
  const kind=note?.kind||'modify';
  const place=(note||hit).chain+':'+(note||hit).id;
  return modal('补充业务说明',`<form class="impact-note-form"><p>选择快照中的步骤，说明片段 ${a.selected+1} 怎样改变了这条链路。人工说明可导出，不改变验证结果。</p>
    ${existing?.kind==='support'?'<p>保存将替换此片段的辅助改动归类。</p>':''}
    <label>功能链路与步骤<select id="note-place" required><option value="">选择步骤</option>${groups}</select></label>
    <label>变化类型<select id="note-kind">${noteOptions(noteTypes,kind)}</select></label>
    <div id="note-extra">${noteExtra(kind,place,note)}</div>
    <label>修改前<textarea id="note-before" required maxlength="600" placeholder="原来的条件、路径或结果">${esc(note?.before)}</textarea></label>
    <label>修改后<textarea id="note-after" required maxlength="600" placeholder="变化后的条件、路径或结果">${esc(note?.after)}</textarea></label>
    <p id="note-error" role="alert"></p></form>`,
    (note?btn('forget-note','移除说明','text-link'):'')+'<i class="grow"></i>'+btn('close','取消','button ghost')+btn('keep-note','保存说明','button primary-button'),'medium','pencil');
}
function collectNote(){
  const [chain,id]=$('#note-place').value.split(':');
  return normalizeImpactNote(DATA.project,{chain,id,kind:$('#note-kind').value,field:$('#note-field')?.value,
    target:$('#note-target')?.value,side:$('#note-side')?.value,shared:$('#note-shared')?.checked,label:$('#note-label')?.value,
    before:$('#note-before').value,after:$('#note-after').value});
}
function updatePatchNotes(session,notes){
  const review=projectPatch(DATA.project,{...session,notes});
  if(matchesExperiment(DATA.project,session,DATA.nameProof)){
    review.title='商品名称上限从 250 缩短至 120';
    review.summary='名称超过 120 个字时创建失败。示例修改了模型，迁移和表列仍为 250。';
  }
  session.notes=notes;
  session.review=review.impacts.length?review:null;
}
function jumpToFragment(index,edit=false){
  const data=incoming;
  data.range='all';data.selected=index;data.limit=Math.max(35,index+1);data.focus=0;
  goCatalog('impact',short(data.fingerprint));
  $('.incoming-row.picked')?.scrollIntoView({block:'nearest'});
  if(edit)openDialog('note');
}
function showProjection(){
  const r=incoming.review;
  if(!r)return openDialog('summary');
  const index=incoming.selected,t=incoming.result.items[index];
  const source=incoming.notes[index]||t?.hits[incoming.focus];
  const p=r.impacts.find(i=>i.chain===source?.chain);
  const id=p?.affected.find(id=>p.edits[id]?.patches.some(a=>a.item===index));
  goCatalog('review',r.id,p?.chain,id);
}
function importRawDialog(){
  const t=incoming.result.items[incoming.selected],file=incoming.files[t.fileIndex];
  return modal('文件差异',`<div class="patch-review">${diffHtml(file.patch)}</div>`,btn('close','完成','button primary-button'),'wide','file-diff');
}
function dispatchIntake(a,x){
  const data=incoming;
  const list=$('.incoming-list'),y=list?.scrollTop;
  switch(a){
    case 'import-links':case 'export-links':case 'keep-link':case 'forget-link':case 'use-link':return linkAction(a,x);
    case 'import-file':$('#patch-input')?.click();return;
    case 'import-local':return loadPatch('local');
    case 'import-paste':return loadPatch('paste');
    case 'import-entity':return loadPatch('entity');
    case 'import-git':return loadPatch('git',x);
    case 'open-impact':return goCatalog('impact',short(data.fingerprint));
    case 'intake-filter':{
      data.range=x;data.focus=0;data.limit=35;
      data.selected=data.result.items.findIndex(t=>x==='all'||t.basis===x);
      render();return;
    }
    case 'project-impact':return showProjection();
    case 'edit-fragment':return jumpToFragment(+x,true);
    case 'jump-fragment':return jumpToFragment(+x);
    case 'incoming-item':data.selected=+x;data.focus=0;break;
    case 'import-hit':data.focus=+x;break;
    case 'intake-more':data.limit+=40;list.innerHTML=intakeItems();list.scrollTop=y;return;
    case 'import-raw':return openDialog('importRaw');
    case 'import-note':return openDialog('note');
    case 'save-auxiliary':{
      if(!$('.impact-note-form').reportValidity())return;
      try{
        const category=$('#support-category').value,reason=$('#support-reason').value;
        const n=normalizeImpactNote(DATA.project,{kind:'support',category,reason});
        const item=data.result.items[data.selected],notes={...data.notes,[data.selected]:n};
        if($('#support-file')?.checked)for(const [i,t] of data.result.items.entries()){
          if(t.fileIndex===item.fileIndex&&!notes[i])notes[i]=n;
        }
        updatePatchNotes(data,notes);closeDialog();break;
      }catch(error){$('#note-error').textContent=error.message;return;}
    }
    case 'import-back':$('.intake-paper')?.scrollIntoView({block:'start'});return;
    case 'keep-note':{
      if(!$('.impact-note-form').reportValidity())return;
      try{
        updatePatchNotes(data,{...data.notes,[data.selected]:collectNote()});
        closeDialog();break;
      }catch(e){$('#note-error').textContent=e.message;return;}
    }
    case 'forget-note':{
      const notes={...data.notes};delete notes[data.selected];
      updatePatchNotes(data,notes);closeDialog();break;
    }
    case 'attach-notes':$('#impact-notes').click();return;
    case 'handoff-impact':return download('saleor-'+short(data.fingerprint)+'-handoff.md',patchHandoff(DATA.project,data,DATA.nameProof),'text/markdown;charset=utf-8');
    case 'export-impact':return download('saleor-impact-'+short(data.fingerprint)+'.json',noteBundle(data));
    default:return;
  }
  render();if($('.incoming-list'))$('.incoming-list').scrollTop=y||0;
  focusCatalog(true);
}
document.addEventListener('change',async e=>{
  if(['note-kind','note-place'].includes(e.target.id)){
    const n={label:$('#note-label')?.value,field:$('#note-field')?.value,side:$('#note-side')?.value,
      target:$('#note-target')?.value,shared:e.target.id==='note-kind'&&$('#note-shared')?.checked};
    $('#note-extra').innerHTML=noteExtra($('#note-kind').value,$('#note-place').value,n);
    $('#note-error').textContent='';return;
  }
  if(e.target.id==='impact-notes'){
    const file=e.target.files[0],session=incoming;e.target.value='';
    if(!file)return;
    try{
      if(file.size>8*1024*1024)throw new Error('记录超过 8 MiB，请核对文件。');
      const record=JSON.parse(await file.text());
      if(incoming!==session)return;
      const notes=reattachNotes(DATA.project,session,record);
      if(!Object.keys(notes).length)return toast('该记录没有人工说明','info');
      updatePatchNotes(incoming,notes);incoming.range='all';
      incoming.selected=Number(Object.keys(notes)[0]);incoming.focus=0;
      incoming.limit=Math.max(35,incoming.selected+1);
      render();$('.incoming-row.picked')?.scrollIntoView({block:'nearest'});
      toast('已核对补丁并载入 '+Object.keys(notes).length+' 条说明，验证状态不变');
    }catch(error){toast(error instanceof SyntaxError?'请选择导出的 JSON 定位记录':error.message,'circle-alert');}
    return;
  }
  if(e.target.id!=='patch-input')return;
  const file=e.target.files[0];e.target.value='';
  if(file)loadPatch('file',file);
});
function fileFunctions(name){
  const anchors=S.saleor.anchors[name]||[];
  const linked=projectChains.map(c=>({c,ids:c.steps.filter(id=>anchors.some(v=>v.id===id))})).filter(t=>t.ids.length);
  const changes=auditCases.filter(r=>r.record.files.some(f=>f.path===name));
  if(!linked.length&&!changes.length)return '';
  return `<div class="file-business"><h4>关联业务</h4>
    ${linked.map(({c,ids})=>btn('chain:'+c.id+':'+ids[0],icon('route',15)+'<span><strong>'+c.title+'</strong> · '+ids.map(id=>'第 '+(c.steps.indexOf(id)+1)+' 步').join('、')+'</span>'+icon('arrow-up-right',14),'file-business-link')).join('')}
    ${changes.map(r=>btn('audit:'+r.id,icon('git-compare',15)+'<span>'+auditNumber(r)+' · '+r.title+'</span>'+icon('arrow-up-right',14),'file-business-link')).join('')}</div>`;
}

function localReviewActions(r){
  return btn('open-impact',icon('arrow-left',14)+'片段列表','button ghost')+
    (r.auxiliary.length?btn('dialog:summary','辅助改动 · '+r.auxiliary.length,'button ghost'):'')+
    (r.pending.length?btn('jump-fragment:'+r.pending[0],'待确认 · '+r.pending.length,'button ghost'):'')+
    btn('all-files:0',icon('file-diff',15)+'全部差异','button ghost')+
    btn('handoff-impact',icon('download',15)+'导出交接单','button ghost')+
    btn('export-impact',icon('download',15)+'导出记录','button primary-button');
}
function localReviewInsight(v){
  const {d,n,p,c,edit}=v;
  const patch=edit.patches?.[B.patch]||edit.patches?.[0];
  const notes=edit.notes||[];
  const item=patch&&incoming.result.items[patch.item],manual=patch&&incoming.notes[patch.item];
  const why=item?`<p class="why-change">片段 ${patch.item+1} · ${manual?'根据人工说明绘制，实际结果待验证。':esc(impactReason(item))}</p>`:'';
  const comparison=notes.map(note=>{
    const kind=note.kind||'modify',label=kind==='modify'?fieldTitles[note.field||'implementation']:noteTypes[kind];
    return effectPair('片段 '+(note.item+1)+' · '+label,note.before,note.after)+
      (kind==='move'?effectPair('执行顺序','第 '+d.from+' 步','第 '+d.to+' 步'):'');
  }).join('');
  const jump=p.affected.map(id=>{
    const entry=changeAt(p,id);
    return btn('focus-node:'+id,icon('locate-fixed',15)+esc((entry.after||entry.before).label)+icon('arrow-right',14),'audit-jump');
  }).join('');
  const info=patch?why+comparison+linkedImpactPanel(item)+codeBlock(v)+
    `<div class="intake-tools">${btn('jump-fragment:'+patch.item,'查看定位','text-link')}
     ${btn('edit-fragment:'+patch.item,icon('pencil',15)+(manual?'编辑说明':'补充业务说明'),'button ghost')}</div>`:
    '<p class="why-change">此步骤作为快照上下文显示。</p>'+nodeProperties(n)+
    '<div class="section-cut"><h3>关联步骤</h3>'+jump+'</div>';
  return `<div class="insight-pad"><div class="insight-position">${btn('chain-back',icon('arrow-left',15)+'链路图','back-graph')}
    ${c.title} · 第 ${d.to||d.from} 步<i class="grow"></i>${patchEvidenceTag()}</div>
    <div class="insight-title"><h2>${esc(n.label)}</h2>${tag(notes.length?changeKinds[d.kind]:edit.declarations?.length?'字段约束变化':item?'候选位置':'上下文',edit.declarations?.length?'orange':'neutral')}</div>
    ${B.side!=='both'&&!d[B.side]?btn('audit-side:both','当前版本没有这个步骤 · 返回对照','action-path'):''}
    ${info}${stepDrill(c,d.id)}${c.steps.includes(d.id)?sourceAnchor(n.file,n.line):''}</div>`;
}

function auxiliaryDialog(){
  const a=incoming,t=a.result.items[a.selected],n=a.notes[a.selected];
  const others=a.result.items.filter((item,i)=>i!==a.selected&&item.fileIndex===t.fileIndex&&!a.notes[i]);
  const category=n?.category||({'测试':'test','文档':'doc','规则或配置':'tool'})[t.scope]||'other';
  return modal('归为辅助改动',`<form class="impact-note-form">
    <p>片段 ${a.selected+1} · ${esc(t.path)}。适用于无需画成业务链路的变化。修改规则、权限或运行时配置时，请另外核对行为。</p>
    ${n&&n.kind!=='support'?'<p>保存将替换原来的业务说明。</p>':''}
    <label>改动类型<select id="support-category">${noteOptions(supportTypes,category)}</select></label>
    <label>判断依据<textarea id="support-reason" required maxlength="600" placeholder="说明为什么没有直接标注功能步骤">${esc(n?.reason)}</textarea></label>
    ${others.length?`<label><input type="checkbox" id="support-file"> 同时归类此文件其余 ${others.length} 个未说明片段</label>`:''}
    <p id="note-error" role="alert"></p></form>`,
    (n?.kind==='support'?btn('forget-note','移除归类','text-link'):'')+'<i class="grow"></i>'+btn('close','取消','button ghost')+btn('save-auxiliary','保存归类','button primary-button'),'medium','file-diff');
}
function scopeSummaryDialog(){
  const a=incoming;
  const count=a.result.items.length-Object.keys(a.notes).length;
  return modal('审查汇总',`<div class="intake">
    <p>${a.review?'当前图中已列出已关联步骤。':'暂未定位到功能步骤。'}还有 ${count} 个片段待确认。人工归类不代表已经完成验证。</p>
    ${a.result.items.slice(0,200).map((t,i)=>{
      const n=a.notes[i];
      const title=n?.kind==='support'?supportTypes[n.category]:n?'业务说明':'待确认';
      return btn('jump-fragment:'+i,tag(title)+'<span class="pair"><strong>片段 '+(i+1)+' · '+esc(t.path)+'</strong><small>'+
        esc(n?.reason||n?.after||t.reason)+'</small></span>'+icon('chevron-right',14),'file-business-link');
    }).join('')}${a.result.items.length>200?'<p>仅列出前 200 个片段。完整列表可从片段列表查看。</p>':''}</div>`,
    btn('open-impact','片段列表','button ghost')+btn('export-impact','导出记录','button primary-button'),'medium','file-diff');
}
