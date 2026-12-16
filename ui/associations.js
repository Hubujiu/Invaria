const linksKey='stepLinks-'+DATA.project.pin;
function storedLinks(){
  try{return catalogLinks(DATA.project,readLocal(linksKey,[]));}catch{return [];}
}
let knownLinks=storedLinks();
function refreshSuggestions(data){
  data.suggestions=suggestAssociations(DATA.project,S.saleor,data.result,knownLinks);
}
function storeLinks(values){
  knownLinks=catalogLinks(DATA.project,values);
  saveLocal(linksKey,knownLinks);
  if(incoming)refreshSuggestions(incoming);
  const saved=JSON.stringify(storedLinks())===JSON.stringify(knownLinks);
  if(!saved)toast('浏览器未能持久保存，请导出关联文件','circle-alert');
  return saved;
}
function linksDialog(){
  const links=knownLinks.map(({path,chain,id},i)=>`<div class="file-business-link">
    <span class="pair"><strong>${getChain(chain).title} · ${businessSteps[id].label}</strong><small>${esc(path)}</small></span>
    ${ib('forget-link:'+i,'x','移除关联 '+(i+1))}</div>`).join('');
  return modal('文件与步骤的关联',`<div class="intake">
    <p>下次修改同一文件时，先提示这里保存的功能步骤。你仍需要确认本次改动的行为。</p>
    <p>关联仅包含路径、链路与步骤标识。它们保存在当前浏览器，绑定快照 ${short(DATA.project.pin)}。可以导出给接手人。</p>
    <input type="file" accept=".json,application/json" id="link-file" hidden>
    ${links||'<p>暂未保存。给补丁补充业务说明后，选择「记住文件关联」即可添加。</p>'}</div>`,
      btn('import-links','导入关联','button ghost')+(links?btn('export-links','导出关联','button ghost'):'')+
      '<i class="grow"></i>'+btn('close','完成','button primary-button'),'medium','network');
}
function suggestionPanel(){
  const a=incoming,list=a.suggestions?.[a.selected];
  if(!list?.length)return '';
  const item=a.result.items[a.selected];
  const renderCandidate=(s,i)=>{
    const info=s.kind==='remembered'?'已保存关联':s.kind==='file'?'同文件':s.via.length+' 层静态导入';
    const path=s.via.map(({path,line})=>sourceAnchor(path,line)).join('');
    const title=getChain(s.chain).title+' · 第 '+s.step+' 步 · '+businessSteps[s.id].label;
    return `<div class="manual-note"><span>${info}</span>
      <strong>${esc(title)}</strong>${path}
      ${s.via.length?'<small> → '+esc(item.path)+'</small>':''}
      <div class="intake-tools">${btn('chain:'+s.chain+':'+s.id,'查看链路','text-link')}
        ${btn('use-link:'+i,'按此步骤填写','text-link')}</div></div>`;
  };
  return `<div class="section-cut"><h3>排查线索 · ${list.length}</h3>
    <p>按历史关联或最短导入路径列出。需核对具体调用与业务影响。</p>
    ${list.slice(0,2).map(renderCandidate).join('')}
    ${list.length>2?'<details class="guide-detail"><summary>其他 '+(list.length-2)+' 个可能的步骤</summary>'+list.slice(2).map((s,i)=>renderCandidate(s,i+2)).join('')+'</details>':''}</div>`;
}
function rememberLinkButton(t,n){
  const index=knownLinks.findIndex(v=>v.path===t.path&&v.id===n.id&&v.chain===n.chain);
  return index===-1?btn('keep-link',icon('bookmark',14)+'记住文件关联','text-link'):btn('dialog:links',icon('bookmark',14)+'已保存关联','text-link');
}
function linkAction(a,x){
  try{
    if(a==='import-links')return $('#link-file').click();
    if(a==='export-links')return download('saleor-links-'+short(DATA.project.pin)+'.json',linkBundle(DATA.project,knownLinks));
    if(a==='use-link'){
      const link=incoming.suggestions[incoming.selected][+x];
      openDialog('note');
      const sel=$('#note-place');
      sel.value=link.chain+':'+link.id;
      sel.dispatchEvent(new Event('change',{bubbles:true}));
      return;
    }
    if(a==='keep-link'){
      const n=incoming.notes[incoming.selected],t=incoming.result.items[incoming.selected];
      if(storeLinks([...knownLinks,{path:t.path,chain:n.chain,id:n.id}]))toast('已记住文件关联。其他改动只会收到步骤提示。');
      return render();
    }
    if(a==='forget-link'){
      storeLinks(knownLinks.filter((_,i)=>i!==+x));
      render();if(S.dialog?.type==='links')renderDialog();
    }
  }catch(e){toast(e.message,'circle-alert');}
}
document.addEventListener('change',async e=>{
  if(e.target.id!=='link-file')return;
  const file=e.target.files[0],dialog=S.dialog;e.target.value='';
  if(!file)return;
  try{
    if(file.size>4*1024*1024)throw new Error('关联文件过大。');
    const records=readLinks(DATA.project,JSON.parse(await file.text()));
    if(dialog!==S.dialog)return;
    const count=knownLinks.length;
    if(storeLinks([...knownLinks,...records]))toast('新增 '+(knownLinks.length-count)+' 个文件关联');
    render();renderDialog();
  }catch(error){toast(error instanceof SyntaxError?'请选择有效的 JSON 关联记录':error.message,'circle-alert');}
});
