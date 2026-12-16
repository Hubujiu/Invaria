// Suggested links are weaker than statement/function hits and must never be
// counted as confirmed, executed or as evidence of a call at runtime.
const savedFormat='invaria-file-links-v1';
export function catalogLinks(project,links){
  if(!Array.isArray(links)||links.length>2000)throw new Error('一次最多保存 2,000 个业务关联。');
  const unique=new Map();
  for(const link of links){
    const {path,chain,id}=link||{};
    if(typeof path!=='string'||!path||path.length>1024||/[:\\\x00-\x1f]/.test(path)||
      path.split('/').some(k=>!k||k==='..'||k==='.')||!project.chains.some(c=>c.id===chain&&c.steps.includes(id)))
      throw new Error('文件路径或业务步骤无效，未保存。');
    unique.set(JSON.stringify([path,chain,id]),{path,chain,id});
  }
  return [...unique.values()];
}
export function linkBundle(project,links){
  return {format:savedFormat,snapshot:project.pin,links:catalogLinks(project,links)};
}
export function readLinks(project,record){
  if(record?.format!==savedFormat||record.snapshot!==project.pin)
    throw new Error('业务关联属于其他快照，需要核对目录版本。');
  return catalogLinks(project,record.links);
}
function testSource(path){
  return /(^|\/)(tests?\/|test_|conftest\.py)/.test(path);
}
// Index the first two import edges from each known step. A shortest path for
// each source file is sufficient. Type-only imports and tests cannot act as
// business entry points. The map is built once even for a many-file diff.
const pathCache=new WeakMap();
function associationPaths(snapshot){
  if(pathCache.has(snapshot))return pathCache.get(snapshot);
  const {files,anchors,edges,typingOnly={}}=snapshot;
  const keys=snapshot.keys instanceof Map?snapshot.keys:new Map(files.map((f,i)=>[f,i]));
  const paths=new Map();
  for(const source of Object.keys(anchors||{})){
    const start=keys.get(source);
    if(start===undefined||testSource(source))continue;
    const seen=new Set([start]);
    const queue=[{node:start,via:[]}];
    for(const item of queue){
      const {node,via}=item;
      const path=files[node];
      let record=paths.get(path);
      if(!record||record.depth>via.length){
        record={depth:via.length,entries:[]};
        paths.set(path,record);
      }
      if(record.depth===via.length)record.entries.push({source,via});
      if(via.length===2)continue;
      for(const [next,line] of edges[node]||[]){
        if(seen.has(next)||typingOnly[node]?.includes(line)||!files[next]||testSource(files[next]))continue;
        seen.add(next);
        queue.push({node:next,via:[...via,{path,line}]});
      }
    }
  }
  pathCache.set(snapshot,paths);
  return paths;
}
export function suggestAssociations(project,snapshot,result,links=[]){
  if(result.pin!==project.pin||snapshot.rev!==project.pin)throw new Error('快照与业务目录不匹配。');
  const refs=catalogLinks(project,links);
  const paths=associationPaths(snapshot);
  const items=new Map();
  for(const t of result.items){
    if(items.has(t.path))continue;
    const candidates=new Map();
    const add=(chain,id,kind,via)=>{
      const key=chain.id+':'+id;
      if(candidates.has(key))return;
      candidates.set(key,{chain:chain.id,step:chain.steps.indexOf(id)+1,id,kind,via});
    };
    for(const link of refs){
      if(link.path===t.path)add(project.chains.find(c=>c.id===link.chain),link.id,'remembered',[]);
    }
    if(t.scope==='实现或配置'&&!testSource(t.path)){
      for(const {source,via} of paths.get(t.path)?.entries||[]){
        for(const anchor of snapshot.anchors[source]){
          for(const chain of project.chains){
            if(chain.steps.includes(anchor.id))add(chain,anchor.id,via.length?'import':'file',via);
          }
        }
      }
    }
    items.set(t.path,[...candidates.values()]);
  }
  return result.items.map(t=>items.get(t.path).filter(link=>
    (!t.hits.length||link.kind==='remembered')&&!t.hits.some(h=>h.id===link.id&&h.chain===link.chain)));
}
