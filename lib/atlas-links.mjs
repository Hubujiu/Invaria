// Optional, deliberately explicit comparisons between already hydrated graphs.
// A link records the author's question, never a package resolution or a call.
import { atlasRefs } from './atlas.mjs';

const check=(ok,detail)=>{ if(!ok) throw new Error('Invalid --links: '+detail); };
function fields(value,names,path) {
  check(value && typeof value==='object' && !Array.isArray(value),path+' must be an object');
  for(const key of Object.keys(value)) check(names.includes(key),path+' has unknown field '+key);
  for(const key of names) check(Object.hasOwn(value,key),path+' missing '+key);
}

export function atlasLinks(graphs,input) {
  fields(input,['schema','links'],'document');
  check(input.schema==='invaria-links/1','expected invaria-links/1');
  check(Array.isArray(input.links)&&input.links.length,'expected at least one comparison');
  const byGraph=new Map();
  for(const g of graphs) {
    check(!byGraph.has(g.id),'duplicate graph '+g.id);
    const refs=new Map(atlasRefs(g).map(r=>[r.id,r]));
    // Direct citations own their references. Use the nearest declared origin
    // for a context-only reference, following the reader's deterministic order.
    const owners=new Map();
    for(const n of g.nodes)for(const r of n.refs) owners.set(r.id,n.id);
    for(const [id,owner] of owners)for(const {to} of refs.get(id).deps||[]) {
      if(to && !owners.has(to)) owners.set(to,owner);
    }
    byGraph.set(g.id,{g,refs,owners});
  }
  const endpoint=(item,path)=>{
    fields(item,['graph','pin','ref'],path);
    const target=byGraph.get(item.graph);
    check(target,path+' references unknown graph '+item.graph);
    const {g,refs,owners}=target;
    check(g.pin===item.pin,path+' pin does not match '+g.id);
    const ref=refs.get(item.ref);
    check(ref && owners.has(item.ref) && Array.isArray(ref.lines),path+' references unknown or unbound ref '+g.id+'/'+item.ref);
    return {graph:g.id,pin:g.pin,ref:ref.id,owner:owners.get(ref.id)};
  };
  const seen=new Set();
  return input.links.map((row,index)=>{
    const path='links['+index+']';
    fields(row,['from','to','why'],path);
    check(typeof row.why==='string' && row.why.trim(),path+' missing reason');
    const from=endpoint(row.from,path+'.from'), to=endpoint(row.to,path+'.to');
    check(from.graph!==to.graph,path+' requires distinct graphs. Use deps for an internal comparison.');
    const key=[from,to].map(r=>r.graph+'/'+r.ref).sort().join('|');
    check(!seen.has(key),path+' duplicates comparison '+key);
    seen.add(key);
    return {from,to,why:row.why};
  });
}
