import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { root } from '../lib/repository.mjs';

test('the loopback preview authenticates the page, rejects stale inputs and runs pinned checks', {timeout:50000}, async t=>{
  const child=spawn(process.execPath,['server.mjs'],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe'],
    env:{...process.env,PORT:'0',INVARIA_DB:'',INVARIA_WORKBENCH_ROOT:process.env.INVARIA_TEST_WORKBENCH_ROOT||''}});
  t.after(async()=>{if(child.exitCode===null){const end=once(child,'exit');child.kill();await end;}});
  const [line]=await once(child.stdout,'data',{signal:AbortSignal.timeout(5000)});
  const origin=line.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(origin);
  const res=await fetch(origin);
  const html=await res.text();
  assert.equal(res.status,200);
  const token=html.match(/name="invaria" content="([0-9a-f]{40})"/)?.[1];
  assert.ok(token);
  assert.match(html,/href="atlas.html"/);
  for (const path of ['/atlas.html?project=ticket','/examples/pocket-library/index.html']) {
    const response=await fetch(origin+path);
    assert.equal(response.status,200);
    const body=await response.text();
    assert.match(body,/id="payload" type="application\/json"/);
    assert.equal(body.includes(token),false);
  }
  const post=(path,from=origin)=>fetch(origin+'/api/'+path,{method:'POST',headers:{'x-invaria':token,origin:from}});
  assert.equal((await fetch(origin+'/api/workspace')).status,403);
  assert.equal((await post('verify?id=fixed','http://invalid.test')).status,403);
  assert.equal((await post('verify?id=unknown')).status,400);
  assert.equal((await post('cart-model?id=other')).status,404);
  assert.equal((await post('table?id=product_product','http://invalid.test')).status,403);
  assert.equal((await post('table?id=sqlite_master')).status,400);
  assert.equal((await post('table?id=product_product%20UNION%20SELECT')).status,400);
  assert.equal((await post('table?id=..%2Fsecret')).status,400);
  const mode=await (await post('database')).json();
  assert.deepEqual(mode,{demo:true,workbench:!!process.env.INVARIA_TEST_WORKBENCH_ROOT});
  const shape=await (await post('table?id=product_product')).json();
  assert.equal(shape.engine,'sqlite');
  assert.equal(shape.columns.length,21);
  assert.equal(shape.columns.find(c=>c.name==='name').declaredLength,250);
  assert.equal(shape.columns.find(c=>c.name==='name').maxLength,null);
  assert.equal(shape.table,'product_product');
  assert.equal(shape.demo,true);
  assert.equal(shape.workbench,mode.workbench);
  assert.equal(shape.rows,undefined);
  assert.equal(JSON.stringify(shape).includes(root),false);
  assert.equal((await post('saleor-diff?id=other')).status,404);
  if(existsSync(join(root,'output/sources/saleor/.git'))){
    const inspected=await (await post('saleor-diff?id=tracked')).json();
    assert.equal(inspected.base,'b53cd6818e1bfa31037f27285a248bd89aa1dd06');
    assert.match(inspected.fingerprint,/^[0-9a-f]{64}$/);
  }
  if(existsSync(join(root,'orbit-shop/.git'))) {
    const view=await (await post('workspace?id=work')).json();
    assert.match(view.commit,/^[0-9a-f]{40}$/);
    assert.equal((await post('verify?id=work&fingerprint=outdated')).status,409);
  }
  const real=await (await post('verify?id=risk')).json();
  assert.equal(real.ok,false);
  assert.match(real.engine,/SQLite/);
  assert.equal(real.results[0].violations.length,4);
  const withCases=(path,cases)=>fetch(origin+'/api/'+path,{method:'POST',headers:{'x-invaria':token,origin},body:JSON.stringify({cases})});
  const cases=[{scenario:'race',stock:3,qty:2}];
  const query='regressions?id=risk&commit='+real.commit+'&fingerprint='+real.fingerprint;
  assert.equal((await withCases(query,[{scenario:'__proto__'}])).status,400);
  assert.equal((await withCases('regressions?id=work',cases)).status,409);
  const repro=await (await withCases(query,cases)).json();
  assert.equal(repro.ok,false);
  assert.equal(repro.rows[0].actual.held,4);
  const gate=await (await withCases('preflight?id=fixed',cases)).json();
  assert.equal(gate.regressions.ok,true);
  assert.equal(gate.regressions.commit,gate.candidate);
  assert.equal(gate.ok,true);
  assert.match(gate.log,/Dry run/);
  if(existsSync(join(root,'output/sources/saleor/.git'))) {
    const code=await (await post('source?id=4532')).json();
    assert.match(code.source.split('\n')[197],/raise InsufficientStock/);
  }
});
