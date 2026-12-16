import { compareChains } from './chains.mjs';
import { normalizeImpactNote } from './impact.mjs';

// Build a provisional review from patch fragments. The snapshot supplies
// context only. A statement match cannot, by itself, imply a change in output.
// All positional edits refer to the pre-change order, so additions made against
// the same anchor remain in file/hunk order and don't inherit shifted indices.
export function projectPatch(project,session){
  const {files,result,fingerprint}=session;
  if(result.pin!==project.pin)throw new Error('快照已更换，请重新定位。');
  const entries=Object.entries(session.notes||{}).map(([i,n])=>{
    if(!result.items[+i]||String(+i)!==i)throw new Error('说明对应的差异片段不存在。');
    return [+i,normalizeImpactNote(project,n)];
  });
  const notes=entries.filter(([,n])=>n.kind!=='support');
  const auxiliary=entries.filter(([,n])=>n.kind==='support');
  const marked=new Set(entries.map(([i])=>i));
  const pending=result.items.flatMap((item,i)=>marked.has(i)?[]:[i]);
  const uncovered=[...new Set(pending.map(i=>result.items[i].path))];
  const impacts=[];
  const references=new Map();
  for(const i of pending)for(const hit of result.items[i].hits){
    if(!references.has(hit.chain))references.set(hit.chain,[]);
    references.get(hit.chain).push([i,hit.id]);
  }
  for(const chain of project.chains){
    const anchorIds=chain.steps;
    const operations=notes.filter(([,n])=>n.chain===chain.id||(n.shared&&anchorIds.includes(n.id)));
    const candidates=references.get(chain.id)||[];
    if(!operations.length&&!candidates.length)continue;
    const before=anchorIds.map(id=>({...project.steps[id],id}));
    const source=new Map(before.map(node=>[node.id,node]));
    const target=new Map(before.map(node=>[node.id,{...node}]));
    const edits=Object.create(null),replacements=Object.create(null),moved=new Set();
    const anchored=new Map(),removed=new Set(),fields=new Map();
    function attach(id,i,n){
      const t=result.items[i],file=files[t.fileIndex];
      const edit=edits[id]??={patches:[],notes:[],touched:true};
      if(!edit.patches.some(p=>p.item===i)){
        edit.patches.push({path:t.path,name:'片段 '+(i+1)+' · '+t.path.split('/').at(-1),
          item:i,file:t.fileIndex,hunk:t.hunkIndex,find:file.hunks[t.hunkIndex]?.header||''});
      }
      if(n)edit.notes.push({item:i,...n});
      return edit;
    }
    const put=(id,side,node)=>{
      if(!anchored.has(id))anchored.set(id,{before:[],after:[]});
      anchored.get(id)[side].push(node);
    };
    for(const [i,n] of operations){
      const {id,kind='modify'}=n;
      const newId='patchNode'+i;
      if(kind==='add'||kind==='replace'){
        const node={id:newId,label:n.label,output:n.after};
        const edit=attach(newId,i,n);
        edit.beforeNote=n.before;edit.afterNote=n.after;
        if(kind==='add'){put(id,n.side,node);continue;}
        replacements[id]=newId;
        target.set(id,node);
      }
      const edit=attach(id,i,n);
      if(['remove','move','replace'].includes(kind)){
        if(edit.operation)throw new Error('「'+project.steps[id].label+'」有多条位置变更，请先合并或修正说明。');
        edit.operation=kind;edit.beforeNote=n.before;edit.afterNote=n.after;
        if(kind==='move'){moved.add(id);put(n.target,n.side,target.get(id));}
        else if(kind==='remove')removed.add(id);
      }else if(kind==='branch'){
        for(const [lookup,key] of [[source,'before'],[target,'after']]){
          const node=lookup.get(id);
          node.routes=[...(node.routes||[]),{id:'patchRoute'+i,guard:'分支',target:n[key]}];
        }
      }else{
        const field=kind==='policy'?'rule':n.field||'implementation';
        const key=id+':'+field;
        if(!fields.has(key))fields.set(key,{id,field,pairs:[]});
        const pairs=fields.get(key).pairs;
        if(!pairs.some(p=>p.before===n.before&&p.after===n.after))pairs.push(n);
        if(kind==='policy')edit.policy=true;
      }
    }
    for(const [id,edit] of Object.entries(edits)){
      if(removed.has(id)||replacements[id]){
        if(edit.notes.length>1)throw new Error('同一步骤不能同时移除或替换并修改内部行为，请核对关联步骤。');
      }
      if(moved.has(id)&&anchored.has(id))throw new Error('移动中的步骤不能用作其他变更的位置基准，请选未移动的步骤。');
    }
    for(const {id,field,pairs} of fields.values()){
      source.get(id)[field]=pairs.map(n=>n.before).join(' / ');
      target.get(id)[field]=pairs.map(n=>n.after).join(' / ');
    }
    for(const [i,id] of candidates){
      const edit=attach(id,i);
      const selected=(result.items[i].links||[]).filter(ref=>ref.deltas?.length&&
        ref.steps.some(s=>s.chain===chain.id&&s.id===id));
      if(!selected.length||operations.some(([,n])=>n.id===id))continue;
      // The field declaration is known. Its behavioural effects still need
      // human review. Keep the fragment pending and never synthesize outputs.
      const deltas=selected.flatMap(ref=>ref.deltas.map(d=>({...d,field:ref.field})));
      (edit.declarations??=[]).push(...deltas);
      for(const [map,side] of [[source,'before'],[target,'after']])
        map.get(id).contract=edit.declarations.map(d=>d.field+' '+d.key+'='+d[side]).join(' / ');
      edit.unknown=true;
    }
    const after=anchorIds.flatMap(id=>{
      const group=anchored.get(id);
      return [...(group?.before||[]),...(!moved.has(id)&&!removed.has(id)?[target.get(id)]:[]),...(group?.after||[])];
    });
    const diff=compareChains(before,after,{replacements,annotations:edits,moved});
    const focus=diff.affected.find(id=>edits[id]?.notes.length)||diff.affected[0];
    if(diff.affected.length)impacts.push({chain:chain.id,...diff,edits,focus});
  }
  const primary=notes[0]?.[1].chain||impacts[0]?.chain;
  const focus=impacts.find(item=>item.chain===primary)?.focus;
  const counts=impacts.map(p=>p.chain);
  const support=Object.create(null);
  for(const [i,n] of auxiliary){
    const path=result.items[i].path;
    if(!uncovered.includes(path))support[path]='含辅助改动';
  }
  return {id:'draft-'+fingerprint.slice(0,7),local:true,primary,focus,impacts,uncovered,pending,auxiliary,
    title:'新变更的链路对照',summary:'已关联 '+counts.length+' 条链路，人工说明 '+notes.length+' 个片段，辅助改动 '+auxiliary.length+' 个，待确认 '+pending.length+' 个。字段声明按差异显示，业务影响仍需复核。',
    record:{base:project.pin,head:fingerprint,files},support,edits:{},evidence:'尚未验证',
    categories:[...new Set([...impacts.flatMap(p=>p.categories),...(pending.length?['unknown']:[])])]};
}
