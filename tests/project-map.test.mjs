import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {after, before} from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const sample=join(root,'examples/pocket-library'), scripts=join(root,'skills/invaria-flow/scripts');
const pin='09f17b1c797bf67c61ca1bfde7a254a1d40fa4cf', base='6168b3424874da4384fb028c61ede97bfc08fb27';
const project=join(sample,'project.json'), receipts=join(sample,'receipts.json');
const read=name=>readFileSync(name,'utf8'), json=name=>JSON.parse(read(name));
const save=(path,doc)=>writeFileSync(path,JSON.stringify(doc));
const payload=file=>JSON.parse(read(file).match(/<script id="payload" type="application\/json">([\s\S]+?)<\/script>/)[1]);
const check=(name,fn)=>test(name,{skip:!python&&'需要 Python 3.12'},fn);
let dir,repo,index;

function run(cmd,args,cwd=root,fail=false){
  const child=spawnSync(cmd,args,{cwd,encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024,windowsHide:true});
  if(child.error)throw child.error;
  if(fail){
    assert.notEqual(child.status,0);
    assert.equal(child.stdout,'');
    assert.doesNotMatch(child.stderr,/Traceback/);
    return child.stderr;
  }
  assert.equal(child.status,0,child.stderr);
  return child.stdout;
}
function command(script,args,fail=false){
  return run(python,['-B','-X','utf8',join(scripts,script+'.py'),...args],root,fail);
}
function build(spec,args=[],fail=false){
  return command('project_map',[spec,'--repo',repo,'--index',index,...args],fail);
}
function git(...args){
  return run('git',['--no-replace-objects','-c','core.autocrlf=false','-c','core.hooksPath='+join(dir,'no-hooks'),...args],dir);
}

before(()=>{
  if(!python)return;
  dir=mkdtempSync(join(tmpdir(),'project-map-'));
  repo=join(dir,'head');
  index=join(dir,'index');
  const bundle=join(root,'vendor/pocket-library.bundle');
  assert.equal(createHash('sha256').update(readFileSync(bundle)).digest('hex'),
    '8124a422b233199bd06ca437558316b9bac867c9c3067a03c6be681c42d7efa7');
  git('clone','--quiet',bundle,repo);
  assert.equal(git('-C',repo,'rev-parse','HEAD').trim(),pin);
  assert.equal(git('-C',repo,'rev-parse','HEAD~1').trim(),base);
  command('scan',[repo,'--out',index,'--jobs','1']);
});
after(()=>{if(dir)rmSync(dir,{recursive:true,force:true,maxRetries:3})});

check('The offline library, source excerpts and four Mermaid exports regenerate from the two pinned commits',()=>{
  const out=join(dir,'full.html'), args=['--context','3','--receipts',receipts,'--changes'];
  const report=JSON.parse(build(project,[...args,'--html',out]));
  assert.deepEqual([report.source,report.features,report.modules,report.links,report.relations,
    report.operations,report.receipts,report.overviewOnly],['git',4,4,13,1,13,17,[]]);
  assert.deepEqual(read(out),read(join(sample,'index.html')));
  assert.equal(JSON.parse(build(project,[...args,'--verify-html',out])).verified,true);
  assert.match(build(project,[...args,'--html',out],true),/exist|WinError 80/i);
  const data=payload(out);
  assert.equal(data.project.pin,pin);
  assert.equal(data.project.base,base);
  assert.equal(data.receipts.runs.length,17);
  assert.equal(data.project.receiptsSha256,report.receiptsSha256);
  assert.match(data.diff,/-\s*return Reply\("UNAVAILABLE"\)/);
  assert.match(data.diff,/\+\s*return Reply\("WAITING", waitlist.join/);
  assert.doesNotMatch(data.diff,/README\.md/);
  for(const [file,excerpts] of Object.entries(data.excerpts)){
    const source=read(join(repo,file)).split('\n');
    for(const [line,e] of Object.entries(excerpts)){
      assert.deepEqual(e.lines,source.slice(e.start-1,+line+3));
    }
  }
  for(const [id,g] of Object.entries(data.graphs)){
    const file=join(dir,id+'.mmd');
    command('check_graph',[join(sample,id+'.flow.json'),'--repo',repo,'--index',index,'--mermaid',file]);
    assert.equal(read(file),read(join(sample,id+'.mmd')));
    assert.equal(read(file).split('\n').filter(l=>l.includes('-->')||l.includes('-.->')).length,g.edges.length);
  }
  writeFileSync(out,read(out).replace('口袋图书馆','过期版本'));
  assert.match(build(project,[...args,'--verify-html',out],true),/Stale or modified HTML/);
});

check('The original 17 SQLite observations replay byte-for-byte and both versions pass their own tests',()=>{
  const replay=join(dir,'replayed.json');
  run(python,['-I','-B','-X','utf8',join(sample,'replay.py'),'--repo',repo,'--out',replay]);
  assert.equal(read(replay),read(receipts));
  const runs=json(replay).runs;
  const result=id=>runs.find(row=>row.id===id);
  assert.match(result('borrow-busy').response,/OperationalError/);
  assert.match(result('borrow-full').response,/WAITING/);
  assert.match(result('borrow-repeatWait').response,/reused=True/);
  assert.match(result('handoff-rollback').response,/IntegrityError/);
  assert.ok(result('giveBack-rollback').changes.every(c=>c.before===c.after));
  assert.deepEqual(result('handoff-next').changes.map(c=>c.after),['0','RETURNED','BORROWED','WAITING']);
  for(const [revision,count] of [[pin,10],[base,7]]){
    const location=join(dir,'run-'+revision);
    mkdirSync(location);
    // Only the exact fixture blobs are run, independent of the checkout and repository hooks.
    const files=['desk.py','loans.py','shelf.py','schema.sql','test_library.py'];
    if(revision===pin)files.push('waitlist.py');
    for(const name of files)writeFileSync(join(location,name),git('-C',repo,'cat-file','blob',revision+':'+name));
    const output=run(python,['-I','-B','-X','utf8','-c',[
      'import sys,unittest','sys.path.insert(0,sys.argv[1])',
      'suite=unittest.defaultTestLoader.loadTestsFromName("test_library")',
      'result=unittest.TextTestRunner(stream=sys.stdout,verbosity=2).run(suite)',
      'assert result.wasSuccessful() and not result.skipped',
    ].join('\n'),location]);
    assert.match(output,new RegExp('Ran '+count+' tests'));
  }
});

check('Version drift, an unrelated declaration or caller, and an unassigned business step are rejected',()=>{
  const folder=join(dir,'edits'), spec=join(folder,'project.json');
  mkdirSync(folder);
  for(const f of json(project).features)copyFileSync(join(sample,f.flow),join(folder,f.flow));
  for(const [edit,reason] of [
    [m=>m.pin=base,/Mismatched feature or revision/],
    [m=>m.features[0].entry.match='def give_back',/Source mismatch/],
    [m=>m.features[0].roles[0].nodes.pop(),/Unmapped steps/],
    [m=>m.features[0].roles[2].module='shelf',/Invalid module role/],
    [m=>m.features[0].flow='../borrow.flow.json',/sibling/],
    [m=>m.relations[0].ref.line=35,/trigger call site/],
    [m=>m.relations[0].targetRef=m.features[0].entry,/receiving site/],
  ]){
    const m=json(project);
    edit(m);
    save(spec,m);
    assert.match(build(spec,[],true),reason);
  }
  copyFileSync(project,spec);
  for(const [edit,reason] of [
    [g=>g.pin=base,/Mismatched feature or revision/],
    [g=>g.nodes.find(n=>n.id==='take').owner='s4',/not anchored in shelf.exists/],
    [g=>g.scenarios[1].proof=g.scenarios[0].proof,/Repeated receipt/],
    [g=>g.scenarios[0].walk.splice(1,1),/Impossible hop/],
  ]){
    const graph=json(join(sample,'borrow.flow.json'));
    edit(graph);
    save(join(folder,'borrow.flow.json'),graph);
    assert.match(build(spec,[],true),reason);
  }
  const path=join(repo,'desk.py'), original=read(path);
  try{
    writeFileSync(path,original+'\n# unrelated edit\n');
    assert.match(build(project,[],true),/Stale or missing indexed file/);
    assert.match(command('project_map',[project,'--repo',repo],true),/Git source mismatch/);
  }finally{writeFileSync(path,original)}
});

check('Receipts cannot change revision, scenario, step order, module evidence or the recorded response',()=>{
  const path=join(dir,'bad-receipts.json');
  for(const [edit,reason] of [
    [d=>d.pin=base,/scope or revision/],
    [d=>d.runs[0].scenario='full',/does not match scenario/],
    [d=>d.runs[0].trace.reverse(),/does not match walk/],
    [d=>d.runs[0].trace[1].line=4,/Unanchored trace event/],
    [d=>Object.assign(d.runs[0].trace[1],{file:'desk.py',line:20}),/Unanchored trace event/],
    [d=>d.runs[0].response='NOT_SAVED',/Receipt content changed/],
    [d=>d.runs[0].changes[0].after='1',/Receipt content changed/],
  ]){
    const doc=json(receipts);
    edit(doc);
    save(path,doc);
    assert.match(build(project,['--receipts',path],true),reason);
  }
});

function overviewFixture(){
  const doc=json(project);
  const [giveBack,handoff]=[doc.features[1],doc.features[3]];
  const trigger=doc.relations[0].ref;
  doc.modules=doc.modules.filter(m=>['desk','waitlist'].includes(m.id));
  doc.features=[giveBack,handoff];
  for(const f of doc.features){
    delete f.flow;
    delete f.tests;
    delete f.boundary;
    const role=f.roles.find(r=>r.mode==='entry');
    f.roles=[{module:role.module,mode:'entry',label:role.label,refs:[f.entry]}];
  }
  giveBack.roles[0].refs.push(trigger);
  doc.relations[0].targetRef=handoff.entry;
  delete doc.relations[0].node;
  doc.summary='原样展示 </script><script>alert(1)</script>';
  const path=join(dir,'overview.json'),html=join(dir,'overview.html');
  save(path,doc);
  const report=JSON.parse(build(path,['--changes','--html',html]));
  assert.deepEqual(report.overviewOnly,['giveBack','handoff']);
  assert.equal(payload(html).project.summary,doc.summary);
  assert.doesNotMatch(read(html),/<script>alert\(1\)<\/script>/);
  return html;
}

function loopFixture(){
  const src=join(dir,'loop'), db=join(dir,'loop-index'),html=join(dir,'loop.html');
  mkdirSync(src);
  const lines=['def poll(read):','    value = read()','    while value == "again":','        value = read()',
    '    if value == "cancel":','        return "CANCEL"','    return "DONE"'];
  writeFileSync(join(src,'queue.py'),lines.join('\n')+'\n');
  const ref=line=>({file:'queue.py',line,match:lines[line-1].trim()});
  const pin=JSON.parse(command('scan',[src,'--out',db,'--jobs','1'])).snapshot;
  const nodes=[['start','step',1],['poll','decision',3],['done','result',7],['cancel','error',6]]
    .map(([id,kind,line])=>({id,label:id,kind,refs:[ref(line)],terminal:['done','cancel'].includes(id)}));
  const edges=[['begin','start','poll'],['again','poll','poll'],['stop','poll','done'],['abort','poll','cancel']]
    .map(([id,from,to])=>({id,from,to,when:id,signal:id,kind:id==='again'?'loop':'main'}));
  const graph={schema:'invaria-flow/1',id:'poll',pin,title:'轮询',start:'start',nodes,edges,scenarios:[
    {id:'twice',title:'再次轮询',illustration:true,focus:'poll',walk:['start','poll','poll','done']}]};
  save(join(dir,'poll.flow.json'),graph);
  const doc={schema:'invaria-project/1',id:'queue',pin,title:'轮询',summary:'等待后重试',
    modules:[{id:'queue',files:['queue.py'],title:'队列',summary:'从队列读取'}],features:[
      {id:'poll',title:'轮询',actor:'服务',summary:'读取结果',entry:ref(1),flow:'poll.flow.json',
       roles:[{module:'queue',mode:'entry',label:'轮询',nodes:nodes.map(n=>n.id)}]}]};
  const path=join(dir,'loop.json');
  save(path,doc);
  const report=JSON.parse(command('project_map',[path,'--repo',src,'--index',db,'--html',html]));
  assert.equal(report.source,'snapshot');
  assert.deepEqual([report.flows.poll.loops,report.flows.poll.outcomes,report.flows.poll.scenarios],[1,2,1]);
  assert.deepEqual(payload(html).graphs.poll.edges,edges);
  return html;
}

check('The first pass can use only file references and an illustrated loop does not hide alternate outcomes',async()=>{
  const overview=overviewFixture(), loop=loopFixture();
  if(process.env.INVARIA_LIBRARY_BROWSER==='1'){
    const {checkLibrary}=await import('./library.browser.mjs');
    await checkLibrary(join(sample,'index.html'),overview,loop);
  }
});
