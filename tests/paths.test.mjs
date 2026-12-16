import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { root } from '../lib/repository.mjs';

const info=JSON.parse(gunzipSync(readFileSync(join(root,'vendor/saleor-index.json.gz'))));
const source=name=>readFileSync(join(root,'ui',name+'.js'),'utf8');
const {candidatePaths,makePlan,pathSteps,handoffMarkdown}=new Function(
  "const filename=s=>s.split('/').at(-1);\n"+source('saleor')+'\n'+source('routes')+
  '\nreturn {candidatePaths,makePlan,pathSteps,handoffMarkdown};')();
info.reverse={};
for(const [id,edges] of Object.entries(info.edges))
  for(const [next,line] of edges)(info.reverse[next]??=[]).push([Number(id),line]);
const checkout=info.files.indexOf('saleor/graphql/checkout/mutations/checkout_complete.py');
const management=info.files.indexOf('saleor/warehouse/management.py');
const tests=info.files.indexOf('saleor/warehouse/tests/test_stock_management.py');

test('a new maintainer can trace checkout to stock and export the actual import anchors',()=>{
  const plan=makePlan(info,management,2,checkout);
  assert.equal(plan.group,'entry');
  assert.equal(plan.pick.entry,checkout);
  assert.equal(plan.pick.test,tests);
  const path=pathSteps(plan,plan.pick.entry);
  assert.deepEqual(path.map(s=>info.files[s.id]),[
    'saleor/graphql/checkout/mutations/checkout_complete.py',
    'saleor/checkout/complete_checkout.py',
    'saleor/warehouse/management.py'
  ]);
  assert.deepEqual(path.map(s=>s.line),[13,71,undefined]);
  const markdown=handoffMarkdown(info,plan);
  assert.ok(markdown.includes(info.rev));
  assert.match(markdown,/checkout_complete\.py#L13/);
  assert.match(markdown,/complete_checkout\.py#L71/);
  assert.match(markdown,/test_stock_management\.py#L12/);
  assert.match(markdown,/未运行 Saleor 测试/);
  assert.ok(!markdown.includes('undefined'));
  for(const {id,line} of [...path,...pathSteps(plan,tests)]) {
    if(!line)continue;
    const expected=info.code[info.files[id]].split('\n')[line-1].trim();
    assert.equal(info.samples[id][line],expected);
    assert.ok(markdown.includes(expected));
  }
});

test('every two-hop route uses real edges, is acyclic and skips known typing-only imports',()=>{
  let checked=0;
  for(const [target,file] of info.files.entries()) {
    if(!file.endsWith('.py'))continue;
    const plan=candidatePaths(info,target,2);
    for(const id of new Set(Object.values(plan.groups).flat())){
      const steps=pathSteps(plan,id);
      assert.ok(steps.length>=2&&steps.length<=3);
      assert.equal(steps.at(-1).id,target);
      assert.equal(steps.length,new Set(steps.map(s=>s.id)).size);
      for(const step of steps.slice(0,-1)) {
        assert.ok(info.edges[step.id].some(([to,line])=>line===step.line&&to===step.to));
        assert.ok(!info.typingOnly[step.id]?.includes(step.line));
        assert.ok(info.samples[step.id][step.line]);
      }
      checked++;
    }
  }
  assert.ok(checked>1000);
});

test('unconnected files remain unconnected, with a clear limitation in the handoff',()=>{
  const plan=makePlan(info,info.files.indexOf('README.md'),4);
  assert.deepEqual(plan.pick,{entry:null,test:null,direct:null});
  assert.deepEqual(pathSteps(plan,plan.pick.entry),[]);
  assert.match(handoffMarkdown(info,plan),/当前范围没有相应路径/);
});
