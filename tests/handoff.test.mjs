import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { root } from '../lib/repository.mjs';

function analyze(...args){
  const proc=spawnSync(process.execPath,['scripts/impact.mjs',...args],
    {cwd:root,encoding:'utf8',timeout:15000,windowsHide:true});
  return {status:proc.status,output:proc.stdout,err:proc.stderr};
}
const source='examples/stock.diff',record='examples/stock.review.json';

test('the examples use exact source fingerprints and regenerate the checked-in Markdown handoff',()=>{
  const missing=analyze(source,'--require-reviewed');
  assert.equal(missing.status,1);
  assert.equal(JSON.parse(missing.output).summary.unresolved,2);
  const complete=analyze(source,'--review',record,'--require-reviewed');
  assert.equal(complete.status,0);
  const summary=JSON.parse(complete.output).summary;
  assert.equal(summary.verification,'unverified');
  assert.equal(summary.described,1);assert.equal(summary.supporting,1);
  assert.deepEqual(summary.chains.map(c=>c.steps[0].to),[3,3]);
  const text=analyze(source,'--review',record,'--markdown');
  assert.equal(text.status,0);
  assert.equal(text.output.replaceAll('\r\n','\n'),readFileSync(join(root,'examples/stock.md'),'utf8').replaceAll('\r\n','\n'));
});
test('documentation changes can be classified independently and stale review input is rejected',()=>{
  const path='examples/channel-description.diff';
  const stale=analyze(path,'--review',record,'--require-reviewed');
  assert.equal(stale.status,2);
  assert.match(stale.err,/指纹/);
  const reviewed=analyze(path,'--review','examples/channel-description.review.json','--require-reviewed');
  assert.equal(reviewed.status,0);
  const result=JSON.parse(reviewed.output);
  assert.equal(result.summary.supporting,2);
  assert.deepEqual(result.summary.chains,[]);
  assert.ok(result.suggestions[0][0].via.length===2);
});
