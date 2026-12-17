// Overlay history is limited to public example and Saleor references. Worktree
// source text, account inputs, search terms and database imports stay local.
function inspectorKey(d){
  if(!d)return '';
  const {type,arg,line}=d;
  const key=type==='lcRef'?'entity~'+arg+(line?'~'+line:''):
    type==='lcVirtual'?'virtual~'+arg+(line?'~'+line:''):
    type==='lcProof'?'proof~'+arg:
    type==='lcCode'?'code~'+arg:type==='lcOrm'?'orm~'+arg:
    type==='ssource'?'file~'+arg+'~'+(+line||0):'';
  return key+(key&&d.expanded?'~full':'');
}
let restoringInspector=false,closingInspectorStack=false;
const inspectorAddress=(base,key='')=>location.pathname+location.search+(key?(base||'#')+'!'+key:base==='#'?'':base);
function inspectorUrl(replace=false){
  if(restoringInspector||restoringUrl)return;
  const key=inspectorKey(S.dialog);
  if(!key)return;
  const [base,old]=(location.hash||'#').split('!');
  if(old===key)return;
  const back=history.state?.inspector;
  let depth=back?.base===base&&back.key===old?back.depth:0;
  // A shared URL starts at the card itself. Give it a parent before going
  // deeper, so the close button never navigates out of this document.
  if(old&&!replace&&!depth){
    history.replaceState(null,'',inspectorAddress(base));
    history.pushState({inspector:{base,key:old,depth:1}},'',inspectorAddress(base,old));
    const previous=dialogStack.at(-1);
    if(previous&&inspectorKey(previous)===old)previous.navigationDepth=1;
    depth=1;
  }
  const next={base,key,depth:depth+(replace?0:1)};
  S.dialog.navigationDepth=next.depth;
  history[replace?'replaceState':'pushState']({inspector:next},'',inspectorAddress(base,key));
}
function closeInspector(all=false){
  const [base,key]=location.hash.split('!');
  const nav=history.state?.inspector;
  if(key&&(all||key===inspectorKey(S.dialog))){
    const distance=all?nav?.depth:1;
    const index=globalThis.navigation?.currentEntry?.index;
    const available=index>=0?index:history.length-1;
    if(nav?.base===base&&nav.key===key&&nav.depth>0&&distance<=available){
      closingInspectorStack=all;
      history.go(-distance);
      return;
    }
    // Browsers cap their history. A long cycle can evict the first entry.
    const parent=!all&&dialogStack.at(-1),prior=inspectorKey(parent);
    const state=prior?{inspector:{base,key:prior,depth:parent.navigationDepth||0}}:null;
    history.replaceState(state,'',inspectorAddress(base,prior));
  }
  closeDialog(all);
}
function inspectorFocus(root){
  const el=document.activeElement,action=el?.dataset?.act;
  if(!el||!root.contains(el))return null;
  if(!action)return el.id?{id:el.id}:null;
  const same=$$('[data-act]',root).filter(e=>e.dataset.act===action);
  return {action,index:same.indexOf(el)};
}
function focusInspector(focus,root){
  const node=focus.id?$$('[id]',root).find(e=>e.id===focus.id):
    $$('[data-act]',root).filter(e=>e.dataset.act===focus.action)[focus.index];
  if(!node||node.disabled)return false;
  node.focus({preventScroll:true});
  return true;
}
function captureInspector(){
  const body=$('.dialog-body');
  if(!body||!S.dialog)return;
  Object.assign(S.dialog,{scroll:body.scrollTop,left:body.scrollLeft,active:inspectorFocus($('.dialog')),
    details:$$('details',body).map(el=>el.open)});
}
function expandInspector(){
  if(!S.dialog)return;
  captureInspector();
  S.dialog.expanded=!S.dialog.expanded;
  renderDialog();
  inspectorUrl(true);
}
function validOrmDetail(id,view,focus){
  if(!S.saleor||!Object.hasOwn(S.saleor.orm.entities,id))return false;
  if(view==='db'&&focus)return compareTable(id).rows.some(r=>r.column===focus);
  if(view==='tree'&&focus){
    const lineage=new Set([id]);
    for(const key of lineage)for(const parent of domainClass(key).parents)lineage.add(parent);
    return lineage.has(focus);
  }
  return true;
}
function restoreInspector(key){
  if(!key)return;
  const parts=key.split('~');
  const full=parts.at(-1)==='full';
  if(full)parts.pop();
  const [kind,id,view,focus]=parts;
  restoringInspector=true;
  try{
    if(kind==='entity')inspectExample(id,view);
    else if(kind==='virtual'&&S.saleor)inspectVirtual(id,view);
    else if(kind==='code')inspectCode(id);
    else if(kind==='proof'&&['Stale','Atomic'].includes(id))openDialog('lcProof',id);
    else if(kind==='orm'&&validOrmDetail(id,view,focus))inspectORM(id,view,focus);
    else if(kind==='file'&&/^\d+$/.test(id)&&S.saleor?.files[+id]&&/^\d+$/.test(view)&&+view<=S.saleor.sizes[+id])
      showSaleorFile(+id,+view);
    if(S.dialog&&!!S.dialog.expanded!==full){S.dialog.expanded=full;renderDialog();}
    if(inspectorKey(S.dialog)!==key){
      closeDialog(true);
      history.replaceState(null,'',inspectorAddress(location.hash.split('!')[0]));
      toast('引用位置无效，已返回原页面','info');
    }
  }finally{restoringInspector=false;}
}
function inspectorChange(event){
  const old=new URL(event.oldURL).hash.split('!');
  const [base,key]=(location.hash||'#').split('!');
  const dismiss=closingInspectorStack;
  closingInspectorStack=false;
  if(old[0]!==base||!(key||old[1]))return false;
  if(dismiss){closeDialog(true);return true;}
  const depth=history.state?.inspector?.depth||0;
  const back=dialogStack.at(-1);
  if(back&&!inspectorKey(back)&&depth<(S.dialog?.navigationDepth||0)){
    closeDialog();return true;
  }
  if(!key){
    closeDialog(!back||!!inspectorKey(back));
    return true;
  }
  const matches=d=>inspectorKey(d)===key&&(d?.navigationDepth||0)===depth;
  if(matches(S.dialog))return true;
  const parent=dialogStack.findLastIndex(matches);
  if(parent>=0){dialogStack.length=parent+1;closeDialog();return true;}
  if((S.dialog?.navigationDepth||0)>depth)closeDialog(true);
  restoreInspector(key);
  return true;
}
