// Reverse index from pinned evidence lines to business steps. A matching line
// indicates where to investigate, never a passing test or a proven outcome.
export function evidenceLocations(project,orm,data){
  if(orm.pin!==project.pin||data.interfaces.pin!==project.pin||data.quality.pin!==project.pin)
    throw new Error('实体、接口和测试证据不属于当前版本。');
  const {domain,transactions,interfaces,quality}=data;
  const index=new Map(),uses=new Map();
  const remember=(key,chain,id)=>{
    if(!uses.has(key))uses.set(key,new Map());
    uses.get(key).set(chain+'/'+id,{chain,id});
  };
  const locations=key=>[...(uses.get(key)?.values()||[])];
  function add(reference,kind,title,steps,context={}){
    const {file,line}=reference;
    if(!file||!line)return;
    if(!index.has(file))index.set(file,new Map());
    const lines=index.get(file);
    const entity={kind,title,line,steps,...context};
    for(let n=line;n<=(reference.end||line);n++){
      if(!lines.has(n))lines.set(n,[]);
      lines.get(n).push(entity);
    }
  }
  for(const c of project.chains)for(const id of c.steps){
    const tests=quality.chains[c.id].steps[id].tests;
    for(const t of tests)remember('test/'+t,c.id,id);
    for(const {entity,fields} of domain.fieldLinks[id]){
      remember(entity,c.id,id);
      for(const field of fields)remember(entity+'.'+field,c.id,id);
    }
  }
  for(const c of project.chains){
    for(const entry of domain.entryPoints[c.id]){
      const steps=[{chain:c.id,id:entry.starts}];
      if(!entry.op){add(entry,'api',entry.title,steps);continue;}
      const op=interfaces.ops[entry.op],file=interfaces.file;
      const scope={op:op.name};
      add({file,line:op.line},'api',op.method+'.'+op.name,steps,scope);
      const visited=new Set();
      function addInputs(type,args){
        if(visited.has(type))return;
        visited.add(type);
        for(const param of args){
          const key=domain.paramLinks[type]?.[param.name];
          if(key)remember(key,c.id,entry.starts);
          add({file,line:param.line},'api',type+'.'+param.name+' · '+param.type,steps,{...scope,field:key});
          if(param.child&&interfaces.inputs[param.child])addInputs(param.child,interfaces.inputs[param.child].fields);
        }
      }
      addInputs(op.name,op.args);
      if(c.id==='draftCheck')add({file,line:interfaces.canFinalize.line},'api','Order.canFinalize',steps,scope);
    }
    for(const t of quality.chains[c.id].tests){
      if(!locations('test/'+t).some(k=>k.chain===c.id))remember('test/'+t,c.id,c.steps[0]);
    }
    for(const path of transactions[c.id].paths){
      for(const [i,group] of path.groups.entries()){
        const center=group.steps.length?group.steps:[path.groups.slice(i+1).find(g=>g.steps.length)?.steps[0]||c.steps.at(-1)];
        for(const r of group.source)add(r,'tx',group.title+' · '+r.label,center.map(id=>({chain:c.id,id})),{path:path.id,group:group.id});
        for(const [j,lock] of group.locks.entries()){
          for(const r of lock.source)add(r,'lock',lock.title+' · '+r.label,(lock.step?[lock.step]:center).map(id=>({chain:c.id,id})),{path:path.id,group:group.id,lock:j});
        }
      }
    }
  }
  for(const [key,model] of Object.entries(orm.entities)){
    const cl=orm.classes[key];
    for(const f of model.fields){
      const addr=key+'.'+f.name,owner=orm.classes[f.owner];
      if(!owner?.file||!f.line)continue;
      const context={field:addr,table:model.table,column:f.column||'',owner:f.owner};
      const end=owner.ends?.[f.name]||f.line;
      add({file:owner.file,line:f.line,end},'field',addr,locations(addr),context);
    }
    for(const [name,line] of Object.entries(cl.meta||{})){
      if(!['indexes','unique_together','constraints','ordering','db_table','index_together'].includes(name))continue;
      add({file:cl.file,line,end:cl.metaEnds?.[name]},'meta',key+'.Meta.'+name,locations(key),{entity:key,table:model.table});
    }
  }
  for(const [addr,rules] of Object.entries(domain.domainRules)){
    for(const rule of rules)for(const r of rule.source)add(r,'validation',addr+' · '+r.label,locations(addr),{field:addr});
  }
  for(const [address,note] of Object.entries(domain.driftNotes)){
    const [table,column]=address.split('.');
    const key=Object.keys(orm.entities).find(k=>orm.entities[k].table===table);
    if(key)for(const r of note.source)add(r,'migration',address+' · '+r.label,locations(key),{entity:key,table,column});
  }
  for(const c of project.chains){
    const graph=data.businessFlows?.[c.id];
    if(!graph)continue;
    if(graph.pin!==project.pin)throw Error('业务分支和代码版本不一致。');
    for(const node of graph.nodes){
      if(node.id===node.step)continue;
      const before=graph.edges.filter(e=>e.to===node.id);
      const incoming=before.map(e=>({from:e.from,when:e.when,signal:e.signal}));
      for(const r of node.refs)add(r,'branch',node.label+' · '+r.label,[{chain:c.id,id:node.step}],{branch:node.id,incoming});
    }
  }
  for(const [id,t] of Object.entries(quality.tests)){
    const steps=locations('test/'+id);
    add(t,'test',t.title,steps,{test:id});
    for(const r of t.refs)add(r,'test',t.title+' · '+r.label,steps,{test:id});
  }
  for(const rule of quality.rules)for(const r of rule.refs)add(r,'rule',rule.title+' · '+r.label,[],{rule:rule.id});
  return index;
}

// Read only simple named scalar arguments in one unchanged assignment.
// Deliberately skip compound expressions, comments, strings and reordered args.
function scalarChanges(h,side,reference,lines){
  if(reference.kind!=='field'||side!=='before'||!h.removals.includes(reference.line))return [];
  if(h.removals.length!==1||h.insertions.length!==1)return [];
  const before=lines[reference.line-1],after=h.target[h.insertions[0]-h.newStart];
  if(!before||!after||/['"#]/.test(before+after)||!/^ +\w+\s*=\s*[\w.]+\([\w=, ]+\)\s*$/.test(before))return [];
  const deltas=[];
  const parse=text=>{
    const keys=[];
    const signature=text.replace(/\b(max_length|max_digits|decimal_places|blank|null|unique|db_index)\s*=\s*(\d{1,8}|True|False)(?=\s*[,)]|$)/g,(match,key,value)=>{
      keys.push({key,value});return key+'=?';
    });
    return {signature,keys};
  };
  const a=parse(before),b=parse(after);
  if(a.signature!==b.signature||a.keys.length!==b.keys.length)return [];
  a.keys.forEach(({key,value},i)=>{
    if(key===b.keys[i].key&&value!==b.keys[i].value)deltas.push({key,before:value,after:b.keys[i].value});
  });
  return deltas;
}

export function linkDomainPatch(project,snapshot,data,files,mapped){
  if(mapped.pin!==project.pin||snapshot.rev!==project.pin||!snapshot.orm)throw new Error('缺少对应版本的领域索引。');
  const byFile=evidenceLocations(project,snapshot.orm,data),table=new Map(),chains=new Map(project.chains.map(c=>[c.id,c]));
  const fetchLines=path=>{
    if(!byFile.has(path)||!Object.hasOwn(snapshot.code,path))return;
    if(!table.has(path))table.set(path,snapshot.code[path].split('\n'));
    return table.get(path);
  };
  const matches=(lines,start,values)=>lines&&start>0&&values.length&&values.every((s,i)=>lines[start+i-1]===s);
  const items=mapped.items.map(item=>{
    const file=files[item.fileIndex],h=file.hunks[item.hunkIndex];
    if(!h)return item;
    const left=fetchLines(file.old),right=fetchLines(file.next);
    const side=matches(left,h.oldStart,h.source)?'before':matches(right,h.newStart,h.target)?'after':'';
    if(!side)return item;
    const changed=side==='before'?h.removals:h.insertions;
    const references=new Set();
    const path=side==='before'?file.old:file.next;
    for(const n of changed)for(const entry of byFile.get(path).get(n)||[])references.add(entry);
    if(!references.size)return item;
    const links=[];
    const hits=[...item.hits];
    const seen=new Set(hits.map(h=>h.chain+'/'+h.id));
    const checkIds=new Set();
    for(const entry of references){
      const deltas=scalarChanges(h,side,entry,side==='before'?left:right);
      links.push({...entry,...(deltas.length?{deltas}:{})});
      if(entry.test)checkIds.add(entry.test);
      for(const {chain,id} of entry.steps){
        if(entry.kind==='test'||entry.kind==='rule')continue;
        const plan=data.quality.chains[chain];
        for(const test of [...plan.steps[id].tests,...plan.tests])checkIds.add(test);
        if(seen.has(chain+'/'+id))continue;
        seen.add(chain+'/'+id);
        hits.push({chain,id,step:chains.get(chain).steps.indexOf(id)+1,line:entry.line,symbol:entry.title,sourceKind:entry.kind});
      }
    }
    const reason=item.hits.length?item.reason:hits.length?
      '变动行与已标注的定义或实现重叠。以下是需要复核的步骤，尚未确认运行行为。':
      '变动行涉及已收录的证据或定义。没有据此推断业务行为发生改变。';
    return {...item,side,hits,reason,links,basis:item.basis==='unknown'?'reference':item.basis,
      checks:[...checkIds].map(id=>({id,title:data.quality.tests[id].title,command:data.quality.tests[id].command}))};
  });
  return {...mapped,items,chains:[...new Set(items.flatMap(item=>item.hits.map(hit=>hit.chain)))],
    reference:items.filter(z=>z.basis==='reference').length,unknown:items.filter(z=>z.basis==='unknown').length};
}
