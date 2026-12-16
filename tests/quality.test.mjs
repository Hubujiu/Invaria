import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync,readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { root } from '../lib/repository.mjs';
import { project } from '../model/saleor.mjs';
import { quality } from '../model/quality.mjs';

const index=JSON.parse(gunzipSync(readFileSync(join(root,'vendor/saleor-index.json.gz'))));
const references=[...Object.values(quality.tests),...quality.rules].flatMap(t=>t.refs);
const repo=join(root,'output/sources/saleor');

test('all functional chains distinguish journeys, per-step assertions and their limits',()=>{
  assert.equal(quality.pin,project.pin);
  assert.equal(quality.pin,index.rev);
  assert.deepEqual(Object.keys(quality.chains),project.chains.map(c=>c.id));
  const referenced=new Set();
  for(const chain of project.chains){
    const view=quality.chains[chain.id];
    assert.deepEqual(Object.keys(view.steps),chain.steps,chain.id);
    for(const entry of [view,...Object.values(view.steps)]){
      assert.ok(entry.summary);
      assert.equal(typeof entry.gap,'string');
      assert.ok(entry.tests.length||entry.gap,chain.id);
      assert.equal(new Set(entry.tests).size,entry.tests.length);
      for(const id of entry.tests){
        assert.equal(quality.tests[id]?.id,id);
        referenced.add(id);
      }
    }
  }
  assert.deepEqual(referenced,new Set(Object.keys(quality.tests)));
  for(const t of Object.values(quality.tests)){
    assert.match(t.name,/^test_[A-Za-z0-9_]+$/);
    assert.equal(t.command,'uv run pytest --reuse-db '+t.file+'::'+t.name);
    assert.equal('passed' in t,false,'source definitions cannot stand in for test execution');
    assert.ok(t.refs.some(r=>r.file===t.file&&r.line>t.line&&/assert|pytest\.raises/.test(r.text)),t.name);
  }
});
test('representative assertions explicitly separate successful API journeys, callbacks, and concurrency',()=>{
  const {chains,tests}=quality;
  for(const id of ['publish','checkout','cart','draft','coupon','fulfill']){
    assert.equal(tests[chains[id].tests[0]].kind,'端到端');
  }
  assert.ok(tests.publishE2E.refs.some(r=>r.text.includes('create_product_channel_listing(')));
  assert.ok(tests.publishE2E.refs.some(r=>r.text.includes('assert channel_listing_data["isPublished"]')));
  assert.ok(tests.publishE2E.refs.some(r=>r.text.includes('get_product(')));
  assert.ok(tests.channelEvent.refs.some(r=>r.text.includes('mock_product_updated.assert_called_once_with')));
  assert.match(chains.publish.steps.productEvent.gap,/订阅方/);
  assert.deepEqual(chains.checkout.steps.paymentChoice.tests.slice(0,2),['checkoutPaid','checkoutAuthorized']);
  assert.ok(tests.checkoutE2E.refs.some(r=>r.text.includes('checkout_dummy_payment_create')));
  assert.ok(tests.stockFailure.refs.some(r=>r.text.includes('pytest.raises(InsufficientStock)')));
  assert.ok(tests.cartRace.refs.some(r=>r.text.includes('race_condition.RunBefore')));
  assert.match(chains.cart.steps.lock.gap,/锁/);
  assert.match(chains.checkout.steps.allocate.gap,/锁/);
  assert.match(chains.fulfill.steps.fulfillLock.gap,/锁/);
});
test('checks cite all eight project Semgrep definitions, CI selectors, linting and repository hooks',()=>{
  const ruleIds=new Set(quality.rules.map(r=>r.id));
  assert.equal(ruleIds.size,quality.rules.length);
  for(const name of ['precommit','ruff','mypy','semgrep','schema','migrations','pytest','e2e','dependencies','whitespace'])
    assert.ok(ruleIds.has(name),name);
  const configs=index.files.filter(p=>p.startsWith('.semgrep/')&&p.endsWith('.yaml'));
  assert.equal(configs.length,8);
  assert.deepEqual(new Set(quality.rules.filter(r=>r.kind==='Semgrep').map(r=>r.refs[0].file)),new Set(configs));
  const rule=id=>quality.rules.find(r=>r.id===id);
  assert.ok(rule('e2e').refs.some(r=>r.text.includes('-m "e2e"')));
  assert.ok(rule('pytest').refs.some(r=>r.text.includes('-m "not e2e"')));
  assert.ok(rule('ruff').refs.some(r=>r.text.includes('--fix')));
  for(const ref of references){
    const i=index.files.indexOf(ref.file);
    // The AST index counts lines only for Python. YAML and TOML locations
    // are checked directly against their Git blobs in the next test.
    assert.ok(i>=0&&ref.line>0,ref.file+':'+ref.line);
    if(ref.file.endsWith('.py'))assert.ok(ref.line<=index.sizes[i],ref.file+':'+ref.line);
    assert.ok(ref.label&&ref.text);
  }
});
test('offline source excerpts and test symbols match the pinned Git objects, ignoring local edits',
  {skip:!existsSync(join(repo,'.git'))},()=>{
    const cache=new Map();
    function source(path){
      if(!cache.has(path)){
        const text=execFileSync('git',['--no-replace-objects','show',quality.pin+':'+path],
          {cwd:repo,encoding:'utf8',windowsHide:true,timeout:15000,maxBuffer:4e6});
        cache.set(path,text.replaceAll('\r\n','\n').split('\n'));
      }
      return cache.get(path);
    }
    for(const ref of references)
      assert.equal(source(ref.file)[ref.line-1].trim(),ref.text,ref.file+':'+ref.line);
    for(const example of Object.values(quality.tests)){
      const lines=source(example.file);
      assert.ok(lines[example.line-1].startsWith('def '+example.name+'('),example.id);
      if(example.kind==='端到端')
        assert.ok(lines.slice(Math.max(0,example.line-5),example.line-1).includes('@pytest.mark.e2e'),example.name);
    }
  });
