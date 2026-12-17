import test from 'node:test';
import {python as runtime} from './python.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, root, sha } from '../lib/repository.mjs';
import { quality } from '../model/quality.mjs';

const read=path=>readFileSync(join(root,path),'utf8').replaceAll('\r\n','\n');
const json=read('vendor/saleor-quality-runs.json');
const run=JSON.parse(json);

test('the pytest record belongs to this catalog, pinned tree, runner and isolated database setup',()=>{
  assert.equal(run.pin,quality.pin);
  assert.ok(Number.isFinite(Date.parse(run.at)));
  assert.equal(run.runnerHash,sha(read('scripts/prove-quality.py')));
  assert.equal(run.manifestHash,sha(read('vendor/saleor-quality.json')));
  for(const path of ['scripts/prove-quality.py','scripts/saleor_env.py','scripts/saleor_database.py','vendor/saleor-quality.json']){
    const name=path.split('/').at(-1);
    assert.equal(run.inputs[name],sha(read(path)),path);
  }
  assert.match(run.engine,/Django .*PostgreSQL 15.*pytest/);
  assert.equal(run.migrations,1495);
  assert.ok(run.clock.implementation&&run.clock.platform&&run.clock.resolutionMs>0);
  for(const flag of ['--disable-socket','--record-mode=none','no:xdist','--assert=plain'])
    assert.ok(run.flags.includes(flag),flag);
  assert.ok(!run.flags.some(f=>['--nomigrations','--reuse-db','--no-migrations'].includes(f)));
  assert.doesNotMatch(json,/postgres(?:ql)?:\/\/|-----BEGIN |(?:password|secret_key)=|[A-Z]:[\\]{2}|Traceback \(most recent call last\)/i);
});
test('each mapped definition has complete, unique pytest results and totals count parameterized invocations',()=>{
  assert.equal(run.functions,67);
  assert.deepEqual(Object.keys(run.cases).sort(),Object.keys(quality.tests).sort());
  const nodes=new Set();
  const states={pass:'passed',fail:'failed',error:'errors',skip:'skipped'};
  const totals={passed:0,failed:0,errors:0,skipped:0};
  for(const [key,definition] of Object.entries(quality.tests)){
    const id=definition.file+'::'+definition.name;
    const series=run.cases[key];
    assert.ok(series.items.length>0,id);
    assert.equal(series.count,series.items.length,id);
    for(const event of series.items){
      assert.equal(event.node.split('[')[0],id);
      assert.ok(!nodes.has(event.node),event.node);
      nodes.add(event.node);
      assert.ok(Object.hasOwn(states,event.status));
      assert.ok(Number.isSafeInteger(event.ms)&&event.ms>=0);
      if(event.status==='pass')assert.equal(event.problem,'');
      else assert.ok(event.problem);
      if(event.line!==undefined){
        assert.ok(Number.isInteger(event.line)&&event.line>=definition.line);
        assert.ok(event.problem.includes('第 '+event.line+' 行'));
        assert.equal(event.status,'fail');
      }
    }
    for(const [state,field] of Object.entries(states)){
      const count=series.items.filter(item=>item.status===state).length;
      assert.equal(series[field],count);
      totals[field]+=count;
    }
    assert.equal(series.ms,series.items.reduce((sum,item)=>sum+item.ms,0));
    const outcome=series.errors?'error':series.failed?'fail':series.skipped?'skip':'pass';
    assert.equal(series.status,outcome,id);
  }
  for(const [field,total] of Object.entries(totals))assert.equal(run[field],total);
  assert.equal(run.total,nodes.size);
  assert.equal(run.total,76);
  assert.equal(run.exitCode,run.errors||run.failed?1:0);
  const parameterization=Object.entries(run.cases).filter(([,series])=>series.count>1)
    .map(([key,series])=>[key,series.count]);
  assert.deepEqual(Object.fromEntries(parameterization),{
    checkoutTax:2,checkoutPaymentFail:2,fulfillInput:2,twoStores:2,draftStaff:3,totalUndiscounted:4
  });
});
test('the core publication, checkout and controlled race examples passed using their actual source selectors',()=>{
  for(const key of ['publishE2E','productCreate','productType','productInvalid','channelPublish','noCategory','channelEvent',
    'checkoutE2E','checkoutPaid','checkoutAuthorized','stockAllocate','stockFailure','checkoutRetry','cartRace','checkoutRace']){
    assert.equal(run.cases[key].status,'pass',key);
    assert.equal(run.cases[key].count,run.cases[key].passed,key);
  }
});

test('historical reports reconcile by parameter without mixing prior failures into the latest run',()=>{
  assert.ok(Array.isArray(run.history));
  let previous=0;
  for(const entry of run.history){
    const at=Date.parse(entry.at);
    assert.ok(at>previous&&at<Date.parse(run.at));
    previous=at;
    assert.ok(['pytest-reports','pytest-summary'].includes(entry.source));
    assert.match(entry.runnerHash,/^[0-9a-f]{64}$/);
    assert.equal(entry.total,run.total);
    assert.equal(entry.total,entry.passed+entry.failed+entry.errors+entry.skipped);
    assert.equal(entry.total-entry.passed,entry.failures.length);
    const seen=new Set();
    for(const row of entry.failures){
      assert.ok(run.cases[row.id]?.items.some(item=>item.node===row.node));
      assert.ok(!seen.has(row.node));
      seen.add(row.node);
      assert.ok(['fail','skip','error'].includes(row.status));
      assert.ok(row.problem);
      if(row.line!==undefined)assert.ok(row.problem.includes('第 '+row.line+' 行'));
    }
    for(const [status,field] of [['fail','failed'],['skip','skipped'],['error','errors']])
      assert.equal(entry.failures.filter(item=>item.status===status).length,entry[field]);
  }
});
const source=join(root,'output/sources/saleor');
test('reported failure lines point inside their original test functions in the pinned Git tree',
  {skip:!existsSync(join(source,'.git'))},()=>{
    const files=new Map();
    const events=Object.entries(run.cases).flatMap(([id,item])=>item.items.map(row=>({...row,id})));
    for(const {id,line} of [...events,...run.history.flatMap(entry=>entry.failures)]){
      if(line===undefined)continue;
      const definition=quality.tests[id];
      if(!files.has(definition.file)){
        const code=git(source,'--no-replace-objects','show',run.pin+':'+definition.file);
        files.set(definition.file,code.split('\n'));
      }
      const lines=files.get(definition.file);
      assert.ok(lines[line-1]?.trim());
      assert.equal(lines[definition.line-1].split('(')[0],'def '+definition.name);
      assert.ok(line>definition.line);
      assert.ok(!lines.slice(definition.line,line).some(text=>/^def\s/.test(text)),definition.name);
    }
  });

test('the collector rejects partial runs and accounts for setup, assertion and teardown outcomes',
  {skip:runtime ? false : '需要 Python 3.12'},()=>{
    // Importing the observer does not load Saleor, connect to a database or run pytest.
    execFileSync(runtime,['-B','-X','utf8','-c',`
import runpy,sys
from types import SimpleNamespace as Event
sys.path.insert(0,"scripts")
helpers=runpy.run_path("scripts/prove-quality.py")
test={"file":"saleor/tests/test_sample.py","name":"test_sample"}
node=helpers["node_id"](test)
for setup,call,teardown,expected in [
    ("passed","passed","passed","pass"),
    ("passed","failed","passed","fail"),
    ("failed",None,"passed","error"),
    ("passed","passed","failed","error"),
    ("skipped",None,"passed","skip"),
    ("passed","skipped","passed","skip"),
]:
    observer=helpers["Results"]({"sample":test})
    observer.pytest_collection_finish(Event(items=[Event(nodeid=node)]))
    try:
        observer.cases()
    except RuntimeError:
        pass
    else:
        raise AssertionError("An incomplete test was accepted")
    for when,status in (("setup",setup),("call",call),("teardown",teardown)):
        if status:
            observer.pytest_runtest_logreport(Event(nodeid=node,when=when,outcome=status,
                failed=status=="failed",skipped=status=="skipped",duration=.01))
    assert observer.cases()["sample"]["status"]==expected
`],{cwd:root,stdio:'pipe'});
  });

test('ordering trials pin the same five volatile selectors and remain separate from ordinary test history',()=>{
  const raw=read('vendor/saleor-ordering.json');
  const proof=JSON.parse(raw);
  assert.equal(proof.pin,run.pin);
  assert.equal(proof.migrations,run.migrations);
  assert.deepEqual(proof.flags,run.flags);
  for(const part of proof.engine.split(' · '))assert.ok(run.engine.includes(part),part);
  const inputs=Object.keys(proof.inputs).sort();
  assert.deepEqual(inputs,['scripts/prove-ordering.py','scripts/prove-quality.py','scripts/saleor_database.py',
    'scripts/saleor_env.py','vendor/saleor-quality.json']);
  for(const file of inputs)assert.equal(sha(read(file)),proof.inputs[file],file);
  assert.doesNotMatch(raw,/postgres(?:ql)?:\/\/|127\.0\.0\.1:\d+|@example\.test|secret_key|password|Traceback/i);
  const current=Object.entries(run.cases).flatMap(([id,v])=>v.items.map(item=>({id,...item})));
  const known=new Map(current.map(r=>[r.node,r.id]));
  const failures=run.history.flatMap(r=>r.failures);
  assert.equal(known.size,76);
  assert.ok(run.history.some(r=>r.clock?.platform==='Windows'));
  assert.ok([...run.history,run].some(r=>r.clock?.platform==='Linux'&&r.passed===r.total));
  const volatile=new Set(failures.map(f=>f.node));
  assert.equal(volatile.size,5);
  const positions={cartE2E:142,fulfillInput:127,fulfillCreate:36,fulfillApproval:114};
  assert.equal(Object.keys(proof.cases).length,8);
  assert.equal(Object.values(proof.cases).flat().length,24);
  for(const condition of ['distinct-forward','distinct-reverse','tied-forward','tied-reverse']){
    const inverted=condition==='tied-reverse',first=proof.cases[condition],later=proof.cases['added-'+condition];
    assert.deepEqual(new Set(first.map(v=>v.node)),volatile);
    assert.deepEqual(later.map(v=>v.id),['cartE2E']);
    for(const item of [...first,...later]){
      assert.equal(known.get(item.node),item.id);
      assert.equal(item.status,inverted?'fail':'pass');
      const added=later.includes(item);
      assert.equal(item.line,inverted?(added?181:positions[item.id]):null);
      if(inverted){
        const detail=added?'[1, 2, 4, 3]':item.id==='cartE2E'?'[2, 1]':'[2, 3]';
        assert.ok(item.problem.includes(detail));
        assert.ok(failures.some(f=>f.node===item.node&&f.line===item.line),item.node+'#L'+item.line);
      }else assert.equal(item.problem,'');
    }
  }
});
