import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {javaPython, javaPythonReason, python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const skill = join(root, 'skills/invaria-flow');
const stock = join(root, 'examples/stock-java');
const lock = 'requirements-universal.txt';
const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
const pins = Object.fromEntries([...read(join(skill,lock)).matchAll(/^(tree-sitter(?:-java)?)==([\d.]+)/gm)]
  .map(([,key,value]) => [key,value]));
const optional = {skip: javaPython ? false : javaPythonReason};

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'invaria-java-'));
  t.after(() => rmSync(dir, {recursive:true, force:true, maxRetries:3}));
  return dir;
}
function isolatedSkill(dir) {
  const copy = join(dir, 'skill');
  mkdirSync(join(copy, 'scripts'), {recursive:true});
  for (const file of readdirSync(join(skill,'scripts')).filter(name => name.endsWith('.py'))) {
    copyFileSync(join(skill,'scripts',file), join(copy,'scripts',file));
  }
  copyFileSync(join(skill,lock), join(copy,lock));
  return copy;
}
function cli(script,args,{folder=skill,offline=false,status=0}={}) {
  const flags = ['-B','-E','-X','utf8'];
  if (offline) flags.push('-S');
  const result = spawnSync(offline ? python ?? javaPython : javaPython,[...flags,join(folder,'scripts',script+'.py'),...args],
    {cwd:root,encoding:'utf8',timeout:30000,windowsHide:true});
  if (result.error) throw result.error;
  assert.equal(result.status,status,result.stderr || result.stdout);
  return status===1 ? result.stderr : JSON.parse(result.stdout);
}
function revision(repo,source) {
  const git = (...args) => execFileSync('git',['-c','core.hooksPath='+join(repo,'absent-hooks'),'-c','core.autocrlf=false',
    '-c','user.name=Invaria','-c','user.email=review@example.invalid','-c','commit.gpgSign=false',...args],
    {cwd:repo,encoding:'utf8',windowsHide:true,timeout:15000}).trim();
  if (!existsSync(join(repo,'.git'))) git('init','--quiet','--template=');
  writeFileSync(join(repo,'Desk.java'),source);
  git('add','--','Desk.java');
  git('commit','--quiet','-m','change fixture');
  return git('rev-parse','HEAD');
}

test('Java dependencies fail visibly, auto skips once in a mixed project, Python stays independent',
  {skip:python || javaPython ? false : '需要 Python 3.12'}, t => {
  const dir=workspace(t), folder=isolatedSkill(dir), offline={folder,offline:true};
  const missing=join(dir,'missing');
  for (const engine of ['native','universal','auto','scan']) {
    const message = engine==='scan'
      ? cli('scan',[stock,'--out',missing],{...offline,status:1})
      : cli('analyze',[stock,'--out',missing,'--engine',engine,'--facts-only'],{...offline,status:1});
    assert.match(message,/java/i);
    assert.match(message,/tree-sitter/);
    assert.match(message,/requirements-universal\.txt/);
    assert.doesNotMatch(message,/Traceback/);
    if (engine==='auto') assert.match(message,/No available adapter/);
  }
  assert.equal(existsSync(missing),false);
  writeFileSync(join(folder,'scripts/facts_java.py'),'raise AssertionError("retried the declaration adapter")\n');
  const repo=join(dir,'repo'), report=join(dir,'mixed'), index=join(dir,'index');
  mkdirSync(repo);
  writeFileSync(join(repo,'Desk.java'),'class Desk { void send() {} }\n');
  writeFileSync(join(repo,'desk.py'),'raise RuntimeError("must not import")\ndef read():\n    return 1\n');
  cli('analyze',[repo,'--out',report,'--strict','--facts-only'],{...offline,status:3});
  const data=json(join(report,'analysis.json'));
  assert.deepEqual(data.skipped,['Desk.java']);
  assert.deepEqual(data.functions.map(fn=>fn.symbol),['read']);
  assert.equal(data.diagnostics.length,1);
  assert.match(data.diagnostics[0].message,/tree-sitter.*requirements-universal\.txt/);
  cli('analyze',[repo,'--out',join(dir,'only-python'),'--include','*.py','--strict','--facts-only'],offline);
  cli('scan',[repo,'--out',index,'--include','*.py'],offline);
  const manifest=json(join(index,'manifest.json'));
  assert.equal(manifest.java,undefined);
  for(const name of [lock,'syntax_tree.py','java_index.py']) assert.equal(manifest.analyzers[name],undefined);
});

test('Java warm scans preflight the wheels, while readers validate the saved lock and hashes offline',optional,t=>{
  const dir=workspace(t), folder=isolatedSkill(dir), index=join(dir,'index');
  const args=[stock,'--out',index,'--jobs','1','--cache',join(dir,'cache')];
  const lookup=[index,'Stock.reserve'], manifest=join(index,'manifest.json');
  const offline={folder,offline:true};
  assert.equal(cli('scan',args,{folder}).run.reusedStream,false);
  assert.equal(cli('scan',args,{folder}).run.reusedStream,true);
  const saved=read(manifest), data=JSON.parse(saved);
  assert.deepEqual(data.java,{engine:'tree-sitter',versions:pins});
  for(const name of [lock,'syntax_tree.py','java_index.py']) assert.match(data.analyzers[name],/^[a-f0-9]{64}$/);
  assert.match(cli('scan',args,{...offline,status:1}),/requirements-universal\.txt/);
  assert.equal(read(manifest),saved);
  assert.equal(cli('lookup',lookup,offline).nodes[0].guards[0].monitor,'this');
  const graph=[join(stock,'reserve.flow.json'),'--repo',stock,'--index',index];
  assert.equal(cli('check_graph',graph,offline).source,'snapshot');
  data.java.versions['tree-sitter-java']='0.0.0';
  writeFileSync(manifest,JSON.stringify(data));
  assert.match(cli('check_graph',graph,{...offline,status:1}),/grammar version mismatch/);
  writeFileSync(manifest,JSON.stringify({...JSON.parse(saved),parser:'0'.repeat(64)}));
  assert.match(cli('check_graph',graph,{...offline,status:1}),/parser fingerprint mismatch/);
  writeFileSync(manifest,saved);
  appendFileSync(join(folder,'scripts/syntax_tree.py'),'\n# parser input changed\n');
  assert.match(cli('lookup',lookup,{...offline,status:1}),/analyzer changed/);
  const rebuilt=cli('scan',args,{folder});
  assert.deepEqual([rebuilt.run.reusedStream,rebuilt.run.cacheHits],[false,0]);
  assert.notEqual(json(manifest).parser,data.parser);
  const path=join(folder,lock);
  writeFileSync(path,read(path).replace('tree-sitter-java=='+pins['tree-sitter-java'],'tree-sitter-java==0.0.0'));
  assert.match(cli('scan',args,{folder,status:1}),/tree-sitter-java.*requirements-universal\.txt/);
});

test('both Java projections retain local monitor and transaction anchors on each PR side',optional,t=>{
  const dir=workspace(t), repo=join(dir,'source');
  mkdirSync(repo);
  const source=n=>`@Transactional
class Desk {
    public synchronized
    int read() {
        synchronized (this)
        {
            return ${n};
        }
    }
}
`;
  const base=revision(repo,source(1)), head=revision(repo,source(2));
  for(const engine of ['native','auto']){
    const out=join(dir,engine);
    cli('analyze',[repo,'--base',base,'--head',head,'--focus-pr','--context','0','--engine',engine,'--out',out]);
    const data=json(join(out,'analysis.json')), [fn]=data.functions;
    assert.deepEqual(data.engines[0].versions,pins);
    assert.equal(data.engines[0].name,engine==='native'?'java-declarations':'tree-sitter');
    assert.deepEqual(fn.guards.map(g=>[g.kind,g.scope,g.sourceLine,g.end]),
      [['transaction','method',1,9],['synchronized','method',3,9],['synchronized','block',5,8]]);
    assert.equal(fn.guards[2].bodyLine,6);
    for(const field of ['beforeExcerpts','excerpts']){
      for(const n of [1,3,4,5,6,8,9]) assert.equal(data[field]['Desk.java'][n],source(1).split('\n')[n-1]);
    }
    const verify=`import json, sys
from collect_facts import validate
data = json.load(sys.stdin)
guard = data["functions"][0]["guards"][2]
for key, bad in [("sourceLine", 0), ("line", True), ("bodyLine", 9), ("end", 11)]:
    saved, guard[key] = guard[key], bad
    try:
        validate(data, {"Desk.java": 10})
    except ValueError as e:
        assert "Java guard" in str(e) or "Source anchor" in str(e)
    else:
        raise AssertionError(key)
    guard[key] = saved`;
    execFileSync(javaPython,['-B','-E','-S','-X','utf8','-c',verify],
      {cwd:join(skill,'scripts'),input:JSON.stringify(data),windowsHide:true,timeout:10000});
  }
  const out=join(dir,'candidates');
  cli('analyze',[stock,'--engine','native','--facts-only','--out',out]);
  const data=json(join(out,'analysis.json'));
  const call=data.functions.find(f=>f.symbol==='Checkout.submit').calls.find(c=>c.name==='reserve');
  assert.equal(call.target,null);
  assert.deepEqual(call.candidates,[data.functions.find(f=>f.symbol==='Stock.reserve').id]);
  const tree=join(dir,'tree');
  cli('analyze',[stock,'--engine','auto','--facts-only','--out',tree]);
  const reserve=json(join(tree,'analysis.json')).functions.find(f=>f.symbol==='Stock.reserve');
  assert.ok(reserve.cfg && reserve.guards[0].monitor==='this');
});

test('insertions, deletions and reordered overloads use declared types even with identical parameter names',optional,t=>{
  const dir=workspace(t), repo=join(dir,'source');
  mkdirSync(repo);
  const code=types=>'class Desk {\n'+types.map(([type,n])=>'    int code('+type+' value) { return '+n+'; }\n').join('')+
    '    int untouched() { return 88; }\n}\n';
  const a=['String',11], b=['int',22], c=['long',33];
  const first=revision(repo,code([a,b])), insert=revision(repo,code([c,a,b]));
  const swap=revision(repo,code([b,a])), update=revision(repo,code([b,['String',44]]));
  const ambiguous=revision(repo,code([a,['String',55]]));
  const one=revision(repo,code([a])), adjust=revision(repo,code([b]));
  let run=0;
  function review(base,head,engine){
    const out=join(dir,String(++run));
    cli('analyze',[repo,'--base',base,'--head',head,'--engine',engine,'--out',out,'--facts-only']);
    const data=json(join(out,'analysis.json'));
    assert.ok(!data.pr.direct.some(d=>d.symbol==='Desk.untouched'));
    assert.equal(new Set(data.pr.direct.map(d=>d.id)).size,data.pr.direct.length);
    return data;
  }
  for(const engine of ['native','auto']){
    const data=review(first,insert,engine);
    assert.deepEqual(data.functions.filter(f=>f.javaSignature.qualified==='Desk.code').map(f=>f.javaSignature.types),
      [['long'],['String'],['int']]);
    assert.deepEqual(data.pr.direct.map(d=>[d.status,d.before,d.returns.removed]),[['added',null,[]]]);
    const del=review(insert,first,engine);
    assert.deepEqual(del.pr.direct.map(d=>[d.status,d.after,d.returns.added]),[['deleted',null,[]]]);
    const moved=review(first,swap,engine).pr.direct;
    assert.ok(moved.length && moved.every(d=>d.status==='moved'&&!d.returns.added.length&&!d.returns.removed.length));
    const edit=review(first,update,engine).pr.direct.find(d=>d.returns.added.length);
    assert.equal(edit.status,'modified');
    assert.deepEqual(edit.before.javaSignature.types,['String']);
    assert.deepEqual(edit.after.javaSignature,edit.before.javaSignature);
    assert.deepEqual(edit.returns.removed.map(r=>r.value),['11']);
    assert.deepEqual(edit.returns.added.map(r=>r.value),['44']);
    const unknown=review(first,ambiguous,engine).pr.direct;
    assert.ok(unknown.length && unknown.every(d=>d.mapping==='uncertain'&&!d.returns.removed.length&&!d.returns.added.length));
    assert.deepEqual(review(one,adjust,engine).pr.direct.map(d=>d.status),['modified']);
  }
});
