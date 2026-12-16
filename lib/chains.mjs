// A change is aligned on stable business identities. Labels, paths and source
// line numbers may all change without changing an operation's identity.
export const fieldTitles = Object.freeze({
  input:'输入', condition:'判断条件', output:'输出', effect:'副作用',
  exception:'异常与回退', timing:'执行时机', permissions:'权限', contract:'接口约定',
  performance:'资源开销', implementation:'内部实现', rule:'约束条件'
});
export const changeKinds = Object.freeze({
  add:'新增节点', remove:'移除节点', replace:'替换节点', move:'调整顺序',
  branch:'分支变化', modify:'内部变化', relocate:'位置调整', renamed:'名称调整',
  scenario:'新增情景', policy:'规则变化', unknown:'待确认', same:'未变'
});
function sameValue(a,b) {
  if(a===b)return true;
  if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&sameValue(a[k],b[k]));
}
function validateSteps(seq, name) {
  const ids=new Set();
  for(const step of seq){
    if(!step||typeof step.id!=='string'||!step.id||ids.has(step.id))
      throw new Error(name+' needs unique step IDs. Give repeated calls distinct occurrence IDs.');
    ids.add(step.id);
  }
}
// Unique occurrence IDs reduce LCS to an O(n log n) increasing subsequence.
// A new step near the entrance doesn't turn all following steps into moves.
export function alignedIds(before,after) {
  const index=new Map(after.map((v,i)=>[v.id,i])), prev=[], tails=[];
  for(let i=0;i<before.length;i++){
    const j=index.get(before[i].id);
    if(j===undefined)continue;
    let lo=0,hi=tails.length;
    while(lo<hi){
      const m=(lo+hi)>>1;
      if(tails[m].pos<j)lo=m+1;else hi=m;
    }
    prev[i]=lo?tails[lo-1].i:-1;
    tails[lo]={pos:j,i};
  }
  const ids=[];
  for(let i=tails.at(-1)?.i??-1;i>=0;i=prev[i])ids.push(before[i].id);
  return ids.reverse();
}
// Route identity is independent of the branch guard and dispatch mode.
// Include explicit edges to error, retry and async outcomes in "routes".
export function routeDelta(before=[],after=[]) {
  validateSteps(before,'Old routes');validateSteps(after,'New routes');
  const old=new Map(before.map(x=>[x.id,x])), current=new Map(after.map(x=>[x.id,x]));
  return [...new Set([...old.keys(),...current.keys()])].flatMap(id=>{
    const a=old.get(id), b=current.get(id);
    return sameValue(a,b)?[]:[{id,before:a,after:b,kind:a&&b?'modify':a?'remove':'add'}];
  });
}
export function compareChains(before,after,options={}) {
  validateSteps(before,'Old chain'); validateSteps(after,'New chain');
  // If an author moved a particular node, preserve that identity even
  // when two adjacent operations have multiple equally long alignments.
  const displaced=new Set(options.moved||[]);
  const common=alignedIds(before.filter(x=>!displaced.has(x.id)),after.filter(x=>!displaced.has(x.id))), stable=new Set(common);
  const old=new Map(before.map((x,i)=>[x.id,{step:x,pos:i+1}]));
  const current=new Map(after.map((x,i)=>[x.id,{step:x,pos:i+1}]));
  const replaced=new Map();
  for(const [a,b] of Object.entries(options.replacements||{})){
    if(!old.has(a)||!current.has(b)||current.has(a)||old.has(b)||replaced.has(b))throw new Error('Invalid replacement '+a+' → '+b);
    replaced.set(a,b);replaced.set(b,a);
  }
  const changes=[];
  const all=[...new Set([...old.keys(),...current.keys()])];
  for(const id of all){
    const a=old.get(id)?.step,b=current.get(id)?.step;
    const fields=Object.keys(fieldTitles).filter(k=>!sameValue(a?.[k],b?.[k]));
    const edges=routeDelta(a?.routes,b?.routes);
    const kinds=[];
    if(!a||!b)kinds.push(replaced.has(id)?'replace':a?'remove':'add');
    else{
      if(!stable.has(id))kinds.push('move');
      if(edges.length||a.mode!==b.mode)kinds.push('branch');
      if(fields.some(k=>k!=='rule'))kinds.push('modify');
      if(fields.includes('rule'))kinds.push('policy');
      if(a.file!==b.file||a.symbol!==b.symbol||a.module!==b.module)kinds.push('relocate');
      if(a.label!==b.label)kinds.push('renamed');
    }
    const assertion=options.annotations?.[id];
    if(assertion?.scenario)kinds.push('scenario');
    if(assertion?.policy&&!kinds.includes('policy'))kinds.push('policy');
    if(assertion?.unknown||(!kinds.length&&assertion?.touched))kinds.push('unknown');
    changes.push({id,before:a,after:b,from:old.get(id)?.pos,to:current.get(id)?.pos,
      changed:kinds.length>0, kind:kinds[0]||'same', kinds, fields, edges, pair:replaced.get(id)});
  }
  const byId=new Map(changes.map(v=>[v.id,v]));
  const rows=[];
  let ai=0,bi=0;
  for(const anchor of [...common,undefined]){
    const left=[],right=[];
    while(ai<before.length&&before[ai].id!==anchor)left.push(before[ai++].id);
    while(bi<after.length&&after[bi].id!==anchor)right.push(after[bi++].id);
    if(left.length||right.length)rows.push({type:'lanes',left,right});
    if(anchor!==undefined){ rows.push({type:'shared',id:anchor});ai++;bi++; }
  }
  const affected=rows.flatMap(r=>r.type==='lanes'?[...r.right,...r.left]:[r.id])
    .filter(id=>byId.get(id).changed);
  const kinds=[...new Set(changes.flatMap(c=>c.kinds))];
  const categories=[];
  if(kinds.some(k=>['add','remove','move','replace','branch'].includes(k)))categories.push('structure');
  if(kinds.includes('modify'))categories.push('behavior');
  if(kinds.some(k=>['relocate','renamed'].includes(k)))categories.push('location');
  for(const k of ['scenario','policy','unknown'])if(kinds.includes(k))categories.push(k);
  return {rows,changes,before,after,affected:[...new Set(affected)],kinds,categories};
}

// One shared step may affect multiple functional chains. Scope exclusions must
// be explicit. Unknown symbols and unmapped production files stay visible.
export function analyzeReview(project,review,files=[]) {
  const impacts=[], uncovered=[], mapped=new Set();
  const edits=review.edits||{}, used=new Set(), registered=new Set(project.chains.map(c=>c.id));
  for(const chain of project.chains){
    const path=review.paths?.[chain.id]||{};
    const editFor=id=>{
      const edit=edits[id];
      return edit&&(!edit.only||edit.only.includes(chain.id))?edit:undefined;
    };
    const annotations={};
    function snapshot(side) {
      return (path[side]||chain.steps).flatMap(id=>{
        const step=project.steps[id],edit=editFor(id);
        if(!step)throw new Error('Step missing from catalog: '+id);
        if(edit){used.add(id);annotations[id]=edit;}
        if(edit?.[side]===null)return [];
        return [{...step,...edit?.[side],id}];
      });
    }
    const comparison=compareChains(snapshot('before'),snapshot('after'),{annotations,replacements:path.replacements});
    if(!comparison.affected.length)continue;
    for(const id of comparison.affected){
      const edit=editFor(id);
      for(const patch of edit?.patches||[])mapped.add(patch.path);
    }
    impacts.push({chain:chain.id,...comparison});
  }
  for(const id of Object.keys(review.paths||{}))if(!registered.has(id))uncovered.push('未登记的链路 · '+id);
  for(const id of Object.keys(edits))if(!used.has(id))uncovered.push('未定位的节点 · '+id);
  for(const file of files){
    const path=typeof file==='string'?file:file.path;
    if(!mapped.has(path)&&!Object.hasOwn(review.support||{},path))uncovered.push(path);
  }
  if(!impacts.length&&!uncovered.length)uncovered.push('尚未定位功能链路');
  const categories=new Set(impacts.flatMap(p=>p.categories));
  if(uncovered.length)categories.add('unknown');
  return {impacts,uncovered,categories:[...categories]};
}
