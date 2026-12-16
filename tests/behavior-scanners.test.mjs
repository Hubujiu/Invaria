import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {gunzipSync} from 'node:zlib';
import {root,sha} from '../lib/repository.mjs';
import {behavior,verifyBehaviorScanners} from '../scripts/domain-data.mjs';

const {files}=JSON.parse(gunzipSync(readFileSync(join(root,'vendor/saleor-index.json.gz'))));
const digest=path=>sha(readFileSync(join(root,'skills/invaria-flow',path),'utf8').replaceAll('\r\n','\n'));

test('the Saleor behavior scan requires every Python, schema and lookup digest, with no Java inputs',()=>{
  assert.deepEqual(Object.keys(behavior.analyzers).sort(),['lookup.py','python_index.py','scan.py','schema_index.py']);
  verifyBehaviorScanners(files,behavior);
  for(const name of Object.keys(behavior.analyzers)){
    const analyzers={...behavior.analyzers,[name]:'0'.repeat(64)};
    assert.throws(()=>verifyBehaviorScanners(files,{...behavior,analyzers}),/Stale behavior scanner/);
    delete analyzers[name];
    assert.throws(()=>verifyBehaviorScanners(files,{...behavior,analyzers}),/scanner inputs/);
  }
  const analyzers={...behavior.analyzers,'java_index.py':digest('scripts/java_index.py')};
  assert.throws(()=>verifyBehaviorScanners(files,{...behavior,analyzers}),/scanner inputs/);
  assert.throws(()=>verifyBehaviorScanners([...files,'extra.py'],behavior),/scanner inputs/);
});

test('a mixed snapshot requires the Java projection, shared parser and pinned wheel lock',()=>{
  const source=[...files,'Stock.java'];
  const report={stats:{files:behavior.stats.files+1},analyzers:{...behavior.analyzers}};
  assert.throws(()=>verifyBehaviorScanners(source,report),/scanner inputs/);
  const paths=['scripts/java_index.py','scripts/syntax_tree.py','requirements-universal.txt'];
  for(const path of paths) report.analyzers[path.split('/').at(-1)]=digest(path);
  verifyBehaviorScanners(source,report);
  for(const path of paths){
    const analyzers={...report.analyzers,[path.split('/').at(-1)]:'0'.repeat(64)};
    assert.throws(()=>verifyBehaviorScanners(source,{...report,analyzers}),/Stale behavior scanner/);
  }
});
