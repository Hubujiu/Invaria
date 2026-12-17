import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {python,javaPython,javaPythonReason} from './python.mjs';
import {businessFlows} from '../model/flow-catalog.mjs';
import {flowVisits,graphIndex} from '../lib/flow-graph.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const sample=join(root,'examples/stock-java');
const graph=join(sample,'reserve.flow.json');
const check=(name,fn,why=false)=>test(name,{skip:python?why:'需要 Python 3.12'},fn);
const checkJava=(name,fn)=>check(name,fn,!javaPython&&javaPythonReason);
const read=path=>readFileSync(path,'utf8').replaceAll('\r\n','\n');
function workspace(t){
  const dir=join(root,'output');
  mkdirSync(dir,{recursive:true});
  const temp=mkdtempSync(join(dir,'flow-cli-'));
  t.after(()=>rmSync(temp,{recursive:true,force:true,maxRetries:3}));
  return temp;
}
function cli(script,args,fail=false,runtime=python){
  const result=spawnSync(runtime,['-B','-X','utf8',join(root,'skills/invaria-flow/scripts',script+'.py'),...args],
    {cwd:root,encoding:'utf8',timeout:30000,windowsHide:true,maxBuffer:8*1024*1024});
  if(result.error)throw result.error;
  if(fail){
    assert.notEqual(result.status,0);
    assert.equal(result.stdout,'');
    return result.stderr;
  }
  assert.equal(result.status,0,result.stderr);
  return result.stdout;
}

checkJava('scan, lookup and check_graph keep the instance monitor local, validate the source snapshot and export the retry',t=>{
  const tmp=workspace(t),out=join(tmp,'index'),report=join(tmp,'lookup.json'),diagram=join(tmp,'reserve.mmd');
  const args=[sample,'--out',out,'--cache',join(tmp,'cache')];
  const first=JSON.parse(cli('scan',[...args,'--jobs','1'],false,javaPython));
  const again=JSON.parse(cli('scan',[...args,'--jobs','3'],false,javaPython));
  const g=JSON.parse(read(graph));
  assert.equal(first.snapshot,g.pin);
  assert.equal(again.snapshot,first.snapshot);
  assert.equal(again.run.reusedStream,true);
  assert.equal(first.source.files,3);
  assert.equal(first.source.guards,2); // reserve() and available()
  assert.equal(cli('lookup',[out,'Stock.reserve','--depth','1','--output',report]),'');
  const lookup=JSON.parse(read(report));
  assert.equal(lookup.count,1);
  const [reserve,submit]=lookup.nodes;
  assert.deepEqual([reserve.symbol,submit.symbol],['store.Stock.reserve','store.Checkout.submit']);
  assert.deepEqual(submit.guards,[]);
  assert.deepEqual(reserve.guards.map(x=>[x.monitor,x.scope,x.sourceLine,x.end]),[['this','method',16,22]]);
  assert.deepEqual(lookup.calls.map(e=>[e.from,e.to,e.line,e.basis,e.callerGuards]),
    [[submit.id,reserve.id,13,'declared-receiver-and-arity',[]]]);
  const verify=[graph,'--repo',sample,'--index',out,'--mermaid',diagram];
  const result=JSON.parse(cli('check_graph',verify));
  assert.deepEqual([result.source,result.operations,result.loops,result.outcomes],['snapshot',2,1,3]);
  assert.equal(read(diagram),read(join(sample,'reserve.mmd')));
  assert.doesNotMatch(read(diagram),/synchronized|transaction|监视器|事务/);
  assert.deepEqual(g.operations.submit.guards,[]);
  assert.deepEqual(g.nodes.filter(n=>n.owner==='reserve').map(n=>n.id),['reserve']);
  assert.deepEqual(flowVisits(g,'split',graphIndex(g)).visits.get('reserve'),[2,5]);
  assert.match(cli('check_graph',verify,true),/File exists|already exists|WinError 80|Errno 17/i);
  assert.equal(read(diagram),read(join(sample,'reserve.mmd')));
});

checkJava('an edited graph cannot move an owner or monitor, widen a guard, or silently claim a measured path',t=>{
  const tmp=workspace(t),out=join(tmp,'index'),candidate=join(tmp,'changed.flow.json');
  cli('scan',[sample,'--out',out],false,javaPython);
  for(const [edit,pattern] of [
    [g=>g.operations.submit.guards.push(g.operations.reserve.guards[0]),/not declared/],
    [g=>g.operations.reserve.guards[0].end++,/not declared/],
    [g=>g.operations.reserve.guards[0].monitor='Stock.class',/Monitor mismatch/],
    [g=>g.nodes[0].owner='reserve',/Step not anchored in store\.Stock\.reserve: submit/],
    [g=>g.nodes.find(n=>n.id==='reserve').refs.splice(1,1,
      {file:'Stock.java',line:13,match:'return sku;'},
      {file:'Stock.java',line:25,match:'return available;'}),/Step not anchored in store\.Stock\.reserve: reserve/],
    [g=>g.nodes[0].refs[0].match='not present',/Source mismatch/],
    [g=>g.scenarios[0].proof='alsoMeasured',/Classify/],
    [g=>g.scenarios[0].focus='absent',/Invalid focus/],
    [g=>g.scenarios[0].illustration='true',/Classify/],
    [g=>g.edges.find(e=>e.kind==='loop').kind='branch',/Cycle/],
    [g=>g.scenarios[0].walk=['submit','reserved'],/Impossible hop/],
    [g=>g.nodes[0].refs[0].file='../Stock.java',/Unsafe source path/]
  ]){
    const copy=JSON.parse(read(graph));
    edit(copy);
    writeFileSync(candidate,JSON.stringify(copy));
    const error=cli('check_graph',[candidate,'--repo',sample,'--index',out],true);
    assert.doesNotMatch(error,/Traceback/);
    assert.match(error,pattern);
  }
});

check('a parallel Python scan never executes the repository and detects stale files and incomplete indexes',t=>{
  const tmp=workspace(t),repo=join(tmp,'source'),index=join(tmp,'index'),cache=join(tmp,'cache');
  mkdirSync(repo);
  for(const name of ['worker','other','extra','more']){
    writeFileSync(join(repo,name+'.py'),'raise RuntimeError("must not import")\ndef work():\n    return 1\n');
  }
  writeFileSync(join(repo,'service.py'),'from worker import work\ndef call():\n    return work()\n');
  const scan=[repo,'--out',index,'--cache',cache];
  const initial=JSON.parse(cli('scan',[...scan,'--jobs','2']));
  const ambiguous=JSON.parse(cli('lookup',[index,'work']));
  assert.equal(ambiguous.count,4);
  assert.equal(ambiguous.ambiguous,true);
  assert.deepEqual(ambiguous.nodes,[]);
  const found=JSON.parse(cli('lookup',[index,'work','--file','worker.py']));
  assert.deepEqual(found.nodes.map(n=>n.symbol),['worker.work','service.call']);
  assert.equal(found.calls[0].basis,'module-import');
  const file=join(tmp,'mini.flow.json');
  const mini={schema:'invaria-flow/1',title:'读取结果',id:'work',start:'done',pin:initial.snapshot,
    nodes:[{id:'done',kind:'result',label:'返回结果',terminal:true,refs:[{file:'worker.py',line:3,match:'return'}]}],edges:[]};
  writeFileSync(file,JSON.stringify(mini));
  const verify=[file,'--repo',repo,'--index',index];
  assert.equal(JSON.parse(cli('check_graph',verify)).source,'snapshot');
  mini.operations={caller:{file:'service.py',line:2,symbol:'service.call',role:'function'}};
  mini.nodes[0].owner='caller';
  writeFileSync(file,JSON.stringify(mini));
  assert.equal(JSON.parse(cli('check_graph',[file])).operations,'unchecked');
  assert.match(cli('check_graph',verify,true),/Step not anchored in service\.call: done/);
  mini.nodes[0].refs.push({file:'service.py',line:3,match:'return work()'});
  writeFileSync(file,JSON.stringify(mini));
  assert.equal(JSON.parse(cli('check_graph',verify)).operations,1);
  writeFileSync(join(repo,'worker.py'),read(join(repo,'worker.py')).replace('return 1','return 2'));
  assert.match(cli('check_graph',verify,true),/Stale or missing indexed file/);
  const update=JSON.parse(cli('scan',[...scan,'--jobs','1']));
  assert.notEqual(update.snapshot,initial.snapshot);
  assert.equal(update.run.cacheHits,4);
  const manifest=join(index,'manifest.json');
  const corrupt=JSON.parse(read(manifest));
  corrupt.contentHash='0'.repeat(64);
  writeFileSync(manifest,JSON.stringify(corrupt));
  assert.match(cli('lookup',[index,'worker.work'],true),/incomplete source index/);
  assert.match(cli('check_graph',verify,true),/incomplete source index/);
});

const saleor=join(root,'output/sources/saleor');
check('the editable checkout example is also accepted by the independent Python CLI against pinned Saleor',t=>{
  const tmp=workspace(t),index=join(tmp,'index'),diagram=join(tmp,'checkout.mmd'),repo=join(tmp,'checkout');
  const files=new Set(businessFlows.checkout.nodes.flatMap(n=>n.refs.map(r=>r.file)));
  // User edits to the working tree must not enter the test, even on a different local branch.
  const git=(...args)=>execFileSync('git',['--no-replace-objects',...args],{cwd:tmp,stdio:'pipe',windowsHide:true});
  git('clone','--quiet','--no-checkout','--no-tags','--shared',saleor,repo);
  git('-C',repo,'update-ref','--no-deref','HEAD',businessFlows.checkout.pin);
  git('-C',repo,'-c','core.autocrlf=false','restore','--source=HEAD','--worktree','--',...files);
  cli('scan',[repo,'--out',index]);
  const result=JSON.parse(cli('check_graph',['examples/checkout.flow.json','--repo',repo,'--index',index,'--mermaid',diagram]));
  assert.deepEqual([result.source,result.nodes,result.edges,result.forks,result.operations,result.scenarios],['git',31,38,12,2,22]);
  assert.equal(read(diagram),read(join(root,'examples/checkout.mmd')));
  const bad=structuredClone(businessFlows.checkout),candidate=join(tmp,'crossed.flow.json');
  const first=id=>bad.scenarios.find(s=>s.id===id);
  first('payment-success').walk.splice(7,4);
  writeFileSync(candidate,JSON.stringify(bad));
  assert.match(cli('check_graph',[candidate],true),/Route mismatch/);
  bad.edges.find(e=>e.id==='checkoutTotal-payPhase').path='transaction';
  writeFileSync(candidate,JSON.stringify(bad));
  assert.match(cli('check_graph',[candidate],true),/Incompatible paths/);
},!existsSync(join(saleor,'.git'))&&'需要固定版本的 Saleor');

const java=spawnSync('java',['--list-modules'],{encoding:'utf8',windowsHide:true,timeout:5000});
test('real Java threads distinguish a shared Stock instance from two instances for one SKU',
  {skip:!java.stdout?.includes('jdk.compiler@')&&'需要 JDK'},t=>{
    const dir=workspace(t);
    for(const args of [
      ['-m','jdk.compiler/com.sun.tools.javac.Main','-d',dir,'Checkout.java','Stock.java','Demo.java'],
      ['-cp',dir,'store.Demo']
    ]){
      const run=spawnSync('java',args,{cwd:sample,encoding:'utf8',timeout:20000,windowsHide:true});
      assert.equal(run.status,0,run.stderr);
      if(args[0]==='-cp')assert.equal(run.stdout.trim(),
        'shared=1 separate=2 second=RESERVED empty=INSUFFICIENT_STOCK invalid=INVALID_QUANTITY');
    }
  });
