import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const scripts=join(root,'skills/invaria-flow/scripts');
const check=(name,fn)=>test(name,{skip:!python&&'需要 Python 3.12'},fn);
function workspace(t){
  mkdirSync(join(root,'output','pr-context'),{recursive:true});
  const dir=mkdtempSync(join(root,'output','pr-context','run-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  return dir;
}
function git(dir,...args){
  return execFileSync('git',['-c','core.hooksPath='+join(dir,'absent-hooks'),'-c','core.autocrlf=false',
    '-c','user.name=Invaria','-c','user.email=pr@invaria.invalid','-c','commit.gpgSign=false',...args],
    {cwd:dir,stdio:'pipe',windowsHide:true,encoding:'utf8',timeout:15000}).trim();
}
function run(source,args=[],input=null,env={}){
  const code=`import json,sys
from pathlib import Path
from pr_context import build_pr_context,git_diff
`+source;
  const result=spawnSync(python,['-B','-X','utf8','-c',code,...args],{
    cwd:scripts,encoding:'utf8',input:JSON.stringify(input),windowsHide:true,timeout:30000,
    env:{...process.env,...env},maxBuffer:8*1024*1024
  });
  if(result.error)throw result.error;
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}

check('borrow changes from unavailable to waiting, handoff is conditional and an offset alone never touches mine',t=>{
  const tmp=workspace(t),repo=join(tmp,'library');
  git(tmp,'clone','--no-checkout','--quiet',join(root,'vendor/pocket-library.bundle'),repo);
  writeFileSync(join(repo,'desk.py'),'raise RuntimeError("working tree must not be read")\n');
  const result=run(`
from source_snapshot import snapshot
from facts_python import analyze
repo = Path(sys.argv[1])
def scan(name, ref):
    snap = snapshot(repo, repo.parent / name, revision=ref)
    return dict(analyze(snap.root, sorted(snap.hashes)), pin=snap.pin)
base, head = scan("old", "HEAD^"), scan("new", "HEAD")
patch = git_diff(repo, base["pin"], head["pin"])
saved = json.dumps((base, head, patch))
review = build_pr_context(base, head, diff=patch)
assert saved == json.dumps((base, head, patch))
assert review == build_pr_context(base, head, repo)
def only_desk(doc):
    return dict(doc, functions=[f for f in doc["functions"] if f["file"]=="desk.py"])
scoped = build_pr_context(only_desk(base), only_desk(head), repo, paths=["desk.py"])
stats = scoped["summary"]
assert stats["scopeLimited"] and (stats["files"],stats["addedLines"],stats["deletedLines"]) == (1,5,1)
assert (stats["totalFiles"],stats["totalAddedLines"],stats["totalDeletedLines"]) == (6,80,8)
assert stats["unsupportedFiles"] == 2 and stats["binaryFiles"] == 0
assert "schema.sql" not in json.dumps(scoped) and "README.md" not in json.dumps(scoped)
print(json.dumps(review))
`,[repo]);
  assert.equal(result.schema,'invaria-pr/1');
  assert.equal(result.base,'6168b3424874da4384fb028c61ede97bfc08fb27');
  assert.equal(result.head,'09f17b1c797bf67c61ca1bfde7a254a1d40fa4cf');
  const s=result.summary;
  assert.deepEqual([s.files,s.addedLines,s.deletedLines],[6,80,8]);
  assert.deepEqual([s.scopeLimited,s.totalFiles,s.unsupportedFiles],[false,6,2]);
  const direct=result.direct.filter(x=>!x.test);
  assert.deepEqual(direct.map(x=>x.id),['desk.py::borrow','desk.py::give_back','loans.py::activate',
    'waitlist.py::join','waitlist.py::promote']);
  const [borrow,giveBack]=direct;
  assert.equal(borrow.status,'modified');
  assert.deepEqual(borrow.before.lines,[26]);
  assert.deepEqual(borrow.after.lines,[27]);
  assert.ok(borrow.returns.removed.some(x=>x.value.includes('UNAVAILABLE')&&x.line===26));
  assert.ok(borrow.returns.added.some(x=>x.value.includes('WAITING')&&x.line===27));
  assert.ok(borrow.downstream.some(x=>x.id==='waitlist.py::join'&&x.callLine===27));
  assert.ok(borrow.assertions.some(x=>x.side==='after'&&x.changed&&x.line===77&&x.text.includes('WAITING')));
  assert.ok(giveBack.branches.added.some(x=>x.line===39&&x.condition.includes('next_ticket')));
  assert.ok(giveBack.returns.added.some(x=>x.line===40&&x.value.includes('TRANSFERRED')));
  const restore=result.candidates.find(x=>x.id==='shelf.py::put_back');
  assert.deepEqual([restore.previousCallLine,restore.callLine],[37,41]);
  assert.match(restore.condition,/next_ticket/);
  assert.doesNotMatch(restore.previousCondition,/next_ticket/);
  assert.deepEqual(giveBack.before.lines,[]);
  assert.deepEqual(giveBack.after.lines,[38,39,40]);
  assert.ok(result.unmapped.some(x=>x.file==='schema.sql'&&x.side==='after'&&x.line===11));
  assert.ok(result.unmapped.some(x=>x.file==='desk.py'&&x.line===7));
  assert.match(result.gaps.join(' '),/未运行/);
});

check('a new outcome reaches an untouched caller and the repair links the missing case to a changed assertion',t=>{
  const tmp=workspace(t),repo=join(tmp,'tickets');
  git(tmp,'clone','--no-checkout','--quiet',join(root,'vendor/ticket-office.bundle'),repo);
  const [bad,fix]=run(`
from source_snapshot import snapshot
from collect_facts import collect
repo = Path(sys.argv[1])
policy = json.loads(Path(sys.argv[2]).read_text("utf8"))
def scan(name, ref):
    return collect(snapshot(repo, repo.parent / name, revision=ref), "native", policy)
a, b, c = scan("old", "HEAD~2"), scan("change", "HEAD~1"), scan("fix", "HEAD")
print(json.dumps([build_pr_context(a,b,repo,limit=1), build_pr_context(b,c,repo)]))
`,[repo,join(root,'examples/ticket-office/policy.json')]);
  const caller='counter.py::purchase';
  assert.equal(bad.direct.some(r=>r.id===caller),false);
  const candidate=bad.candidates[0];
  assert.deepEqual([candidate.id,candidate.via,candidate.line,candidate.findingLine],
    [caller,'booking.py::place',7,8]);
  assert.match(candidate.reason,/WAITING/);
  assert.deepEqual(bad.findings.introduced.map(x=>x.kind).sort(),
    ['dependency-cycle','layer-violation','layer-violation','unhandled-outcome']);
  assert.deepEqual([fix.summary.introduced,fix.summary.resolved],[0,4]);
  const resolved=fix.findings.resolved.find(x=>x.kind==='unhandled-outcome');
  assert.deepEqual([resolved.side,resolved.line,resolved.handling.side,resolved.handling.line],['before',8,'after',12]);
  const row=fix.direct.find(x=>x.id===caller);
  assert.deepEqual(row.after.lines,[12,13]);
  assert.ok(row.assertions.some(x=>x.changed&&x.line===20&&x.text.includes('正在候补')));
});

check('Chinese labels cannot rewrite PR evidence and every unmapped import or separator has its source text',t=>{
  const tmp=workspace(t),repo=join(tmp,'tickets');
  git(tmp,'clone','--no-checkout','--quiet',join(root,'vendor/ticket-office.bundle'),repo);
  const fixture=join(root,'examples/ticket-office');
  const labels=JSON.parse(readFileSync(join(fixture,'ticket.labels.json')));
  const summary='未验证的标签示例，声称窗口已有候补答复';
  labels.functions['counter.py::purchase'].summary=summary;
  writeFileSync(join(tmp,'labels.json'),JSON.stringify(labels));
  function build(name,...args){
    const folder=join(tmp,name);
    execFileSync(python,['-B','-X','utf8',join(scripts,'analyze.py'),repo,'--engine','native','--base','HEAD~2',
      '--head','HEAD~1','--focus-pr','--policy',join(fixture,'policy.json'),...args,'--out',folder],
      {cwd:tmp,encoding:'utf8',timeout:30000,windowsHide:true});
    return JSON.parse(readFileSync(join(folder,'analysis.json')));
  }
  const before=build('plain'),after=build('named','--labels',join(tmp,'labels.json'));
  assert.ok(after.inputHashes.labels&&!before.inputHashes.labels);
  const entry=after.functions.find(f=>f.id==='counter.py::purchase');
  assert.equal(entry.title,'购票');
  assert.equal(entry.summary,summary);
  assert.ok(entry.cfg.nodes.some(n=>n.caption==='如何答复购票人？'));
  for(const key of ['pr','findings','architecture','sources','beforeSources','excerpts','beforeExcerpts']){
    assert.deepEqual(after[key],before[key],key);
  }
  assert.ok(after.pr.findings.introduced.some(f=>f.function===entry.id&&f.value==='WAITING'));
  assert.equal(JSON.stringify(after.pr).includes(summary),false);
  const uncovered=[];
  for(const gap of after.pr.unmapped){
    assert.equal(gap.side,'after');
    const raw=git(repo,'show',after.pin+':'+gap.file).split('\n');
    for(let n=gap.line;n<=gap.end;n++){
      const source=after.excerpts[gap.file][n];
      assert.equal(source,raw[n-1],gap.file+':'+n);
      uncovered.push(source);
    }
  }
  assert.ok(uncovered.some(s=>s===''));
  assert.ok(uncovered.some(s=>/^(from|import) /.test(s)));
});

const pin='a'.repeat(40),next='b'.repeat(40);
const fn=(name,line,end,rest={})=>({id:'lib.py::'+name,file:'lib.py',symbol:name,line,end,
  params:[],calls:[],branches:[],returns:[],...rest});
const fact=(functions,findings=[],diagnostics=[])=>({functions,findings,diagnostics});
const hunk=(oldLine,oldCount,line,count)=>({oldLine,oldCount,line,count});
function review(before,after,hunks,limit=5,file='lib.py'){
  const patch={base:pin,head:next,files:[{oldFile:file,file,status:'modified',hunks}]};
  return run(`a,b,d,limit=json.load(sys.stdin)
print(json.dumps(build_pr_context(a,b,diff=d,limit=limit)))`,[],
    [{...before,pin},{...after,pin:next},patch,limit]);
}

check('only exact line ownership and resolved test sites qualify, ambiguous and distant callers stay separate',()=>{
  const out=value=>({line:4,kind:'return',value});
  const child=fn('inner',3,5,{returns:[out('A')]});
  const invoke=(name,line,target,candidates=[])=>fn(name,line,line+2,{
    calls:[{name:'inner',line:line+1,target,candidates}]});
  const api=invoke('api',10,child.id);
  const tests=invoke('test_api',21,child.id);
  tests.assertions=[{line:21,end:22,text:'assert inner() == "A"'},{line:23,text:'assert 42'}];
  const unresolved=invoke('test_other',24,null,[child.id]);
  unresolved.assertions=[{line:25,text:'assert other.inner()'}];
  const rows=[fn('outer',1,8),child,api,invoke('indirect',13,api.id),invoke('dynamic',17,null,[child.id]),
    tests,unresolved,fn('a',32,32),fn('b',32,32)];
  const after=structuredClone(rows);
  after[1].returns=[out('B')];
  const result=review(fact(rows),fact(after),[hunk(4,1,4,1),hunk(32,1,32,1)]);
  assert.deepEqual(result.direct.map(x=>x.symbol),['inner']);
  assert.deepEqual(result.direct[0].upstream.map(x=>x.symbol),['api']);
  assert.deepEqual(result.candidates.map(x=>[x.symbol,x.resolution]),[['api','target'],['dynamic','candidate']]);
  assert.deepEqual(result.direct[0].assertions.map(x=>x.text),['assert inner() == "A"']);
  assert.match(result.direct[0].gaps.join(' '),/未找到随之修改/);
  assert.deepEqual(result.unmapped.map(x=>[x.side,x.line]),[['before',32],['after',32]]);
  assert.match(result.unmapped[0].reason,/重叠/);
  const limited=review(fact(rows),fact(after),[hunk(4,1,4,1)],1);
  assert.equal(limited.candidates.length,1);
  assert.equal(limited.direct[0].omitted.candidates,1);
});

check('a declared application route named test_connection remains in the business list',()=>{
  const route=fn('test_connection',2,5,{test:false,declarations:[{kind:'http',path:'/health',line:1}]});
  const helper=fn('test_fixture',8,12,{test:true,declarations:[{kind:'http',path:'/mock',line:7,testOnly:true}]});
  const rows=fact([route,helper]);
  const result=review(rows,rows,[hunk(3,1,3,1),hunk(10,1,10,1)]);
  assert.deepEqual(result.direct.map(x=>[x.symbol,x.test]),[['test_connection',false],['test_fixture',true]]);
});

check('losing layer coverage for one dependency does not undo another repair by the same caller',()=>{
  const module=(file,name,calls=[])=>fn(name,1,5,{id:file+'::'+name,file,calls});
  const call=(target,line=2)=>({line,target:target.id,name:target.symbol});
  const stock=module('db/stock.py','stock'),price=module('db/price.py','price');
  const service=module('service/lookup.py','lookup',[call(price)]);
  const bridge=module('misc/proxy.py','via',[call(stock)]);
  const owner=fn('desk',1,5,{calls:[call(stock),call(price,3)]});
  const violation=(target,line)=>({file:owner.file,kind:'layer-violation',function:owner.id,target:target.id,
    line,confidence:'proven',value:'db',related:[{file:target.file,line:target.line}]});
  const before=fact([owner,stock,price,service],[violation(stock,2),violation(price,3)]);
  const updated={...owner,calls:[call(bridge),call(service,3)]};
  const after={...fact([updated,stock,price,service,bridge]),architecture:{unclassified:[bridge.file]}};
  const {findings,gaps}=review(before,after,[hunk(2,2,2,2)]);
  assert.deepEqual(findings.resolved.map(x=>x.target),[price.id]);
  assert.deepEqual(findings.uncertain.map(x=>[x.target,x.coverageGap.missing,x.coverageGap.callLine]),
    [[stock.id,'bridge',2]]);
  assert.match(gaps.join(' '),/1 处原越层调用/);
});

check('a missing branch may disappear, move or lose evidence without all three being reported as fixes',()=>{
  const old=fn('dispatch',1,8,{calls:[{line:2,name:'read',target:'lib.py::read'}]});
  const read=fn('read',10,16);
  const gap=(value,line=3,confidence='proven')=>({kind:'unhandled-outcome',function:old.id,
    value,line,callLine:2,confidence,message:'missing '+value,related:[{file:'lib.py',line:12}]});
  const before=fact([old,read],[gap('MISSING'),gap('UNCHANGED'),gap('AMBIGUOUS',3,'candidate')]);
  const head=fact([old,read],[gap('NEW'),gap('UNCHANGED',5)]);
  const {findings}=review(before,head,[hunk(3,1,3,1)]);
  assert.deepEqual(findings.resolved.map(x=>x.value),['MISSING']);
  assert.deepEqual(findings.introduced.map(x=>x.value),['NEW']);
  assert.deepEqual(findings.persisting.map(x=>[x.value,x.previousLine,x.line]),[['UNCHANGED',3,5]]);
  assert.deepEqual(findings.uncertain.map(x=>x.value),['AMBIGUOUS']);
  const failed=review(before,fact([read],[],[{file:'lib.py',line:1,message:'parse failure'}]),[hunk(3,1,3,1)]);
  assert.equal(failed.summary.resolved,0);
  assert.equal(failed.findings.uncertain.length,3);
  const lost=review(before,fact([],[],[{file:'lib.py',line:1,message:'parse failure'}]),[hunk(3,1,3,1)]);
  assert.equal(lost.direct[0].mapping,'uncertain');
  assert.equal(lost.direct[0].status,'modified');
  assert.deepEqual(lost.direct[0].calls.removed,[]);
  const recovered=review(fact([],[],[{file:'lib.py',line:1,message:'parse failure'}]),head,[hunk(3,1,3,1)]);
  assert.equal(recovered.summary.introduced,0);
  assert.equal(recovered.summary.uncertain,2);
  const unresolved=review(before,fact([{...old,calls:[]},read]),[hunk(2,1,2,1)]);
  assert.equal(unresolved.summary.resolved,0);
});

check('declarations with positional IDs are matched only when the same file and symbol identify one definition',()=>{
  const old=fn('reserve',2,6,{id:'lib.py::reserve@2.2'});
  const head=fn('reserve',3,7,{id:'lib.py::reserve@3.2'});
  const result=review(fact([old]),fact([head]),[hunk(0,0,1,1),hunk(5,1,6,1)]);
  assert.equal(result.direct.length,1);
  assert.deepEqual([result.direct[0].status,result.direct[0].before.id,result.direct[0].after.id],
    ['modified',old.id,head.id]);
});

check('duplicates, order, guarded outcomes and changed inputs survive line-number normalization',()=>{
  const branch=(line,condition)=>({line,condition,kind:'if'});
  const returns=(line,condition)=>({line,kind:'return',value:'X',condition});
  const old=fn('guard',1,9,{params:['a'],branches:[branch(2,'a'),branch(3,'b'),branch(4,'a')],
    returns:[returns(5,'a'),returns(7,'a')]});
  const head=fn('guard',1,9,{params:['a','b'],branches:[branch(2,'b'),branch(3,'a')],
    returns:[returns(6,'a'),returns(7,'b')]});
  const [row]=review(fact([old]),fact([head]),[hunk(1,8,1,8)]).direct;
  assert.equal(row.branches.reordered,true);
  assert.deepEqual(row.branches.removed,[branch(4,'a')]);
  assert.deepEqual(row.returns.removed,[returns(7,'a')]);
  assert.deepEqual(row.returns.added,[returns(7,'b')]);
  assert.deepEqual([row.before.params,row.after.params],[['a'],['a','b']]);
});

check('Git compares pinned trees offline, follows exact moves, and never invokes configured hooks or diff tools',t=>{
  const tmp=workspace(t),repo=join(tmp,'source'),marker=join(tmp,'unexpected.txt');
  mkdirSync(repo);
  git(repo,'init','--quiet','--template=');
  const save=(name,text)=>writeFileSync(join(repo,name),text);
  const commit=msg=>{
    git(repo,'add','-A');
    git(repo,'commit','--quiet','-m',msg);
    return git(repo,'rev-parse','HEAD');
  };
  const shifted='def relocated():\n    return 24\n';
  const rest='def stable():\n    x = 3\n    return x\n\n\ndef other():\n    return 123\n';
  const renamed='def original():\n    return 10\n';
  save('functions.py',shifted+'\n\n'+rest);
  save('obsolete.py','def obsolete():\n    return "obsolete"\n');
  save('old path.py',renamed);
  save('.gitattributes','*.py diff=trap\n');
  const base=commit('before');
  save('functions.py',rest+'\n\n'+shifted);
  save('新 名.py',renamed);
  save('added.py','def create():\n    return "created"\n');
  save('binary',Buffer.from([0,1,255]));
  rmSync(join(repo,'obsolete.py'));
  rmSync(join(repo,'old path.py'));
  const head=commit('after');
  const tree=git(repo,'rev-parse','HEAD^{tree}');
  const trap='echo invoked >> "$INVARIA_TRAP"';
  mkdirSync(join(repo,'.git','hooks'),{recursive:true});
  for(const hook of ['post-checkout','post-index-change','pre-commit','post-commit']){
    writeFileSync(join(repo,'.git','hooks',hook),'#!/bin/sh\n'+trap+'\n',{mode:0o755});
  }
  for(const key of ['diff.trap.textconv','diff.trap.command','diff.external','core.fsmonitor']){
    git(repo,'config',key,trap);
  }
  const review=run(`
from source_snapshot import snapshot
from facts_python import analyze
repo = Path(sys.argv[1])
base, head, tree = sys.argv[2:]
def doc(name, pin):
    snap = snapshot(repo, repo.parent / name, revision=pin)
    return dict(analyze(snap.root, sorted(snap.hashes)), pin=snap.pin)
a, b = doc("before", base), doc("after", head)
review = build_pr_context(a, b, repo)
assert not git_diff(repo, head, head)["files"]
assert not git_diff(repo, base, head, paths=[])["files"]
assert [f["file"] for f in git_diff(repo, base, head, paths=["functions.py"])["files"]] == ["functions.py"]
large = ["functions.py"] + ["outside-scope/unused" + str(i) + ".py" for i in range(2000)]
scoped = git_diff(repo, base, head, paths=large)
assert [f["file"] for f in scoped["files"]] == ["functions.py"]
assert scoped["totals"]["totalFiles"] == review["summary"]["files"]
assert scoped["totals"]["binaryFiles"] == 1
assert "obsolete.py" not in json.dumps(scoped)
for invalid in [
    lambda: git_diff(repo, tree, head),
    lambda: git_diff(repo, "--output=changed", head),
    lambda: git_diff(repo, base, head, paths=["../outside"]),
    lambda: build_pr_context(a,b,diff={"base":head,"head":base,"files":[]}),
]:
    try:
        invalid()
    except ValueError:
        pass
    else:
        raise AssertionError("accepted malformed or stale input")
print(json.dumps(review))
`,[repo,base,head,tree],null,{GIT_EXTERNAL_DIFF:trap,INVARIA_TRAP:marker});
  assert.equal(existsSync(marker),false);
  assert.deepEqual(Object.fromEntries(review.direct.map(x=>[x.symbol,x.status])),
    {create:'added',obsolete:'deleted',original:'moved',relocated:'moved'});
  const renamedRow=review.direct.find(x=>x.symbol==='original');
  assert.equal(renamedRow.before.file,'old path.py');
  assert.equal(renamedRow.after.file,'新 名.py');
  assert.deepEqual(renamedRow.after.lines,[]);
  const moved=review.direct.find(x=>x.symbol==='relocated');
  assert.deepEqual([moved.before.lines,moved.after.lines],[[1,2],[10,11]]);
  assert.deepEqual(moved.returns,{removed:[],added:[],reordered:false});
  assert.ok(review.unmapped.some(x=>x.file==='binary'&&x.line===null));
});

check('changed tables stay on their test, later assertions are candidates and writes keep their guard and try scope',t=>{
  const tmp=workspace(t),repo=join(tmp,'points');
  mkdirSync(repo);
  git(repo,'init','--quiet','--template=');
  const save=(file,content)=>writeFileSync(join(repo,file),content);
  save('points.py',`def score(samples, factor):
    total = 0
    for sample in samples:
        try:
            amount = int(sample)
            total += amount
        except ValueError:
            amount = 0
    return total
`);
  const checkTable=n=>`import pytest
from points import score

@pytest.mark.parametrize(
    ("factor", "expected"),
    [(2, ${n}), (4, 16)]
)
def test_examples(factor, expected):
    value = score([4], factor)
    assert value == expected
`;
  save('test_points.py',checkTable(4));
  git(repo,'add','-A');
  git(repo,'commit','--quiet','-m','unscaled');
  save('points.py',`def score(samples, factor):
    total = 0
    for sample in samples:
        try:
            amount = int(sample)
        except ValueError:
            amount = 0
        total += amount * factor
    return total
`);
  save('test_points.py',checkTable(8)+`
@pytest.mark.parametrize("x", [1, 2])
def test_scale(x):
    result = score([x], 3)
    assert result == 3 * x

def test_prior():
    assert True
    score([1], 3)

def test_unknown(score):
    result = score([2], 3)
    assert result == 6

def setup_helper():
    result = score([3], 3)
    assert result == 9

raise RuntimeError("the target was executed")
`);
  git(repo,'add','-A');
  git(repo,'commit','--quiet','-m','scaled');
  const report=run(`
from source_snapshot import snapshot
from collect_facts import collect
repo = Path(sys.argv[1])
old = collect(snapshot(repo, repo.parent / "old", revision="HEAD~1"), "native")
new = collect(snapshot(repo, repo.parent / "new", revision="HEAD"), "native")
print(json.dumps(build_pr_context(old,new,repo)))
`,[repo]);
  const find=name=>report.direct.find(d=>d.symbol===name);
  const {assignments,assertions,gaps}=find('score');
  assert.deepEqual(assignments.removed.map(x=>[x.line,x.text]),[[6,'total += amount']]);
  assert.deepEqual(assignments.added.map(x=>[x.line,x.text]),[[8,'total += amount * factor']]);
  assert.match(assignments.removed[0].scope,/try L4/);
  assert.ok(!assignments.added[0].scope);
  assert.equal(assignments.added[0].condition,'sample in samples');
  assert.ok(assignments.added[0].node);
  assert.deepEqual(assertions.map(a=>[a.symbol,a.callLine,a.line,a.changed]),
    [['test_scale',14,15,true],['test_examples',9,10,false]]);
  assert.ok(assertions.every(a=>a.basis==='same-test'&&a.confidence==='candidate'));
  assert.match(gaps.join(' '),/尚未确认/);
  const examples=find('test_examples');
  assert.deepEqual(examples.before.lines,[6]);
  assert.deepEqual(examples.after.lines,[6]);
  assert.equal(examples.line,8);
  assert.match(examples.before.parameters[0].text,/\(2, 4\)/);
  const [table]=examples.after.parameters;
  assert.deepEqual([table.line,table.end,table.changed],[4,7,true]);
  assert.match(table.text,/\(2, 8\)/);
  assert.deepEqual(assertions[1].parameters,[table]);
  assert.ok(!report.unmapped.some(x=>x.line<=7&&x.end>=4));
});

check('assignment summaries require a marked parser node, keep multiline context and cap both sides',()=>{
  const assignments=(a,b)=>({nodes:[
    {id:'a',line:2,end:4,kind:'statement',assignment:true,text:a},
    {id:'b',line:5,end:5,kind:'statement',assignment:true,text:b},
    {id:'c',line:6,end:6,kind:'statement',text:'looks_like = 7'}
  ]});
  const old=fn('route',1,7,{cfg:assignments('first = (price + 1)','second = first')});
  const head=fn('route',1,7,{cfg:assignments('first = (price + 2)','second = 7')});
  const result=review(fact([old]),fact([head]),[hunk(3,1,3,1),hunk(5,2,5,2)]);
  const row=result.direct[0];
  assert.deepEqual(row.assignments.added.map(n=>n.node),['a','b']);
  assert.deepEqual(row.after.lines,[3,5,6]);
  const limited=review(fact([old]),fact([head]),[hunk(3,4,3,4)],1).direct[0];
  assert.deepEqual(limited.assignments.added.map(n=>n.text),['first = (price + 2)']);
  assert.deepEqual(limited.assignments.removed.map(n=>n.text),['first = (price + 1)']);
  assert.match(limited.gaps.join(' '),/另有 1 处新版赋值/);
});

check('HTTP actions compare explicit statuses without inferring a response from losing a route',t=>{
  const tmp=workspace(t),repo=join(tmp,'reservations');
  git(tmp,'init','--quiet',repo);
  for(const status of [200,409]){
    writeFileSync(join(repo,'routes.py'),`from fastapi import FastAPI
from fastapi.responses import JSONResponse
app = FastAPI()

@app.post("/reserve")
def reserve(taken):
    if taken:
        return JSONResponse({"ok": False}, status_code=${status})
    return JSONResponse({"ok": True}, status_code=201)

${status===200?'@app.get("/old")':''}
def previous():
    return JSONResponse({}, status_code=204)
`);
    git(repo,'add','routes.py');
    git(repo,'commit','--quiet','-m',String(status));
  }
  const out=join(tmp,'map');
  execFileSync(python,['-B','-X','utf8',join(scripts,'analyze.py'),repo,'--engine','native','--base','HEAD~1',
    '--head','HEAD','--focus-pr','--facts-only','--out',out],{cwd:tmp,timeout:30000,windowsHide:true});
  const {pr,functions}=JSON.parse(readFileSync(join(out,'analysis.json')));
  const reserve=pr.direct.find(d=>d.symbol==='reserve');
  const previous=pr.direct.find(d=>d.symbol==='previous');
  const actions=functions.find(f=>f.id===reserve.id).responses;
  assert.deepEqual(reserve.responses.removed.map(x=>x.status),[200]);
  assert.deepEqual(reserve.responses.added,[actions.find(x=>x.status===409)]);
  assert.equal(reserve.responses.added[0].condition,'taken');
  assert.ok(reserve.returns.added.some(r=>r.value.includes('409')));
  assert.equal(previous.responses,undefined);
  assert.match(previous.gaps.join(' '),/HTTP 注册/);
});

check('changing only the render target is visible even when calls and implicit returns match',()=>{
  const file='payment.ts';
  const route=view=>fn('show',1,3,{id:file+'::show',file,calls:[{name:'res.render',line:2}],
    returns:[{kind:'implicit',value:'undefined',line:3}],
    responses:[{file,line:2,end:2,framework:'express',receiver:'res',kind:'send',
      method:'render',text:`res.render('${view}')`}]});
  const [d]=review(fact([route('confirmed')]),fact([route('conflict')]),[hunk(2,1,2,1)],5,file).direct;
  assert.deepEqual(d.responses.removed.map(x=>x.text),["res.render('confirmed')"]);
  assert.deepEqual(d.responses.added.map(x=>x.text),["res.render('conflict')"]);
  assert.equal(d.responses.added[0].status,undefined);
  for(const field of ['calls','returns'])assert.deepEqual(d[field],{added:[],removed:[],reordered:false});
});
