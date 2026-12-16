// Directed business graph. A rank is a drawing hint only, never control flow.
// Cycles are explicit edges. Traversal and validation never follow them recursively.
export function graphIndex(graph){
  const nodes=new Map(),incoming=new Map(),outgoing=new Map(),positions=new Set();
  const fail=msg=>{throw Error(graph.id+': '+msg)};
  const valid=name=>typeof name==='string'&&/^[a-zA-Z][a-zA-Z0-9_-]{0,95}$/.test(name);
  const nonempty=value=>typeof value==='string'&&value.trim().length>0;
  const checkPath=item=>{if(item.path!==undefined&&!nonempty(item.path))fail('invalid path '+item.id)};
  if(graph.schema!=='invaria-flow/1'||!valid(graph.id))fail('invalid graph');
  for(const n of graph.nodes){
    if(n.owner&&!Object.hasOwn(graph.operations||{},n.owner))fail('missing operation '+n.id);
    if(!valid(n.id)||!n.label||nodes.has(n.id))fail('duplicate or invalid node '+n.id);
    checkPath(n);
    if(!Number.isInteger(n.rank)||n.rank<0||!['left','center','right'].includes(n.lane))fail('layout '+n.id);
    for(const slot of n.lane==='center'?['left','right']:[n.lane]){
      const key=n.rank+'.'+slot;
      if(positions.has(key))fail('overlapping nodes '+key);
      positions.add(key);
    }
    nodes.set(n.id,n);incoming.set(n.id,[]);outgoing.set(n.id,[]);
  }
  if(!nodes.has(graph.start))fail('no start');
  const ids=new Set();
  for(const e of graph.edges){
    if(!nodes.has(e.from)||!nodes.has(e.to)||!nonempty(e.when)||ids.has(e.id)||!valid(e.id))fail('invalid edge '+e.id);
    if(!nonempty(e.signal))fail('missing signal '+e.id);
    checkPath(e);
    if(new Set([nodes.get(e.from).path,e.path,nodes.get(e.to).path].filter(Boolean)).size>1)fail('incompatible paths '+e.id);
    if(e.from===e.to&&e.kind!=='loop')fail('implicit self-loop '+e.id);
    if(nodes.get(e.from).rank>nodes.get(e.to).rank&&e.kind!=='loop')fail('unmarked cycle '+e.id);
    ids.add(e.id);incoming.get(e.to).push(e);outgoing.get(e.from).push(e);
  }
  const seen=new Set([graph.start]);
  for(const key of seen)for(const e of outgoing.get(key))seen.add(e.to);
  if(seen.size!==nodes.size)fail('unreachable '+[...nodes.keys()].filter(k=>!seen.has(k)));
  for(const [key,n] of nodes){
    if(!n.terminal&&!outgoing.get(key).length)fail('missing outcome '+key);
    if(n.terminal&&outgoing.get(key).length)fail('terminal continues '+key);
    const exits=outgoing.get(key);
    if(new Set(exits.map(x=>x.when.trim())).size!==exits.length)fail('ambiguous guards '+key);
    if(new Set(exits.map(x=>x.to)).size!==exits.length)fail('outcomes need separate targets '+key);
    if(n.kind==='decision'&&exits.length<2)fail('missing alternative '+key);
  }
  // Make non-terminating components an explicit modelling decision, never infer completion.
  const canExit=new Set(graph.nodes.filter(n=>n.terminal).map(n=>n.id));
  for(const id of canExit)for(const e of incoming.get(id))canExit.add(e.from);
  if(canExit.size!==nodes.size)fail('no reachable outcome');
  // Validate the directed graph independently of the visual rows and columns.
  const counts=new Map([...incoming].map(([v,es])=>[v,es.filter(e=>e.kind!=='loop').length]));
  const free=new Set([...counts].filter(([,n])=>!n).map(([id])=>id));
  for(const id of free)for(const e of outgoing.get(id))if(e.kind!=='loop'){
    counts.set(e.to,counts.get(e.to)-1);
    if(!counts.get(e.to))free.add(e.to);
  }
  if(free.size!==nodes.size)fail('implicit cycle');
  for(const e of graph.edges)if(e.kind==='loop'){
    const visit=new Set([e.to]);
    for(const key of visit)for(const hop of outgoing.get(key))visit.add(hop.to);
    if(!visit.has(e.from))fail('invalid loop '+e.id);
  }
  const runs=new Set();
  for(const path of graph.scenarios||[]){
    if(!valid(path.id)||runs.has(path.id))fail('duplicate or invalid scenario '+path.id);
    checkPath(path);
    if((path.illustration!==undefined&&typeof path.illustration!=='boolean')||
       (path.illustration?path.proof!==undefined:!nonempty(path.proof)))fail('choose proof or illustration '+path.id);
    runs.add(path.id);
    const walk=path.walk;
    if(!Array.isArray(walk)||walk[0]!==graph.start||!nodes.get(walk.at(-1))?.terminal)fail('incomplete scenario '+path.id);
    if(path.focus!==undefined&&!walk.includes(path.focus))fail('invalid scenario focus '+path.id);
    for(let i=0;i<walk.length;i++){
      const n=nodes.get(walk[i]),edge=i&&outgoing.get(walk[i-1])?.find(e=>e.to===walk[i]);
      if(!n||(i&&!edge)||(n.path&&path.path!==n.path)||(edge?.path&&path.path!==edge.path))fail('impossible scenario '+path.id+' at '+walk[i]);
    }
  }
  return {nodes,incoming,outgoing};
}

// Determine the observed edges from consecutive nodes, not by simple membership.
// A route may visit the same step more than once.
export function flowVisits(graph,scenario,index){
  const {nodes,outgoing}=index||graphIndex(graph);
  const path=graph.scenarios?.find(x=>x.id===scenario);
  const visits=new Map(),edges=new Set();
  if(path)path.walk.forEach((id,i)=>{
    if(!nodes.has(id))throw Error('Unknown flow visit '+id);
    if(!visits.has(id))visits.set(id,[]);
    visits.get(id).push(i);
    if(i)edges.add(outgoing.get(path.walk[i-1]).find(e=>e.to===id).id);
  });
  return {path,visits,edges};
}
