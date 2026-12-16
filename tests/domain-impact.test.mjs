import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {root,sha} from '../lib/repository.mjs';
import {project} from '../model/saleor.mjs';
import {extendSnapshot} from '../scripts/domain-data.mjs';
import {linkDomainPatch} from '../lib/domain-impact.mjs';
import {mapPatch,parseUnifiedPatch} from '../lib/impact.mjs';
import {projectPatch} from '../lib/projection.mjs';
import {patchHandoff} from '../lib/handoff.mjs';
const snapshot=JSON.parse(gunzipSync(readFileSync(join(root,'vendor/saleor-index.json.gz'))));
const data={project};
const extra=extendSnapshot(snapshot,data);
snapshot.orm=extra.orm;
Object.assign(snapshot.code,extra.code);
const sample=readFileSync(join(root,'examples/product-name.diff'),'utf8').replaceAll('\r\n','\n');
function session(patch){
  const files=parseUnifiedPatch(patch),basic=mapPatch(project,snapshot,files);
  const result=linkDomainPatch(project,snapshot,data,files,basic);
  return {files,result,notes:{},fingerprint:sha(patch)};
}
function single(file,line,replacement='    value = 42'){
  const source=snapshot.code[file].split('\n')[line-1];
  assert.ok(source);
  return session('diff --git a/'+file+' b/'+file+'\n@@ -'+line+' +'+line+' @@\n-'+source+'\n+'+replacement+'\n');
}
test('a single model edit yields two explicit steps, an actual column, before/after literals and rerun candidates',()=>{
  const state=session(sample),item=state.result.items[0];
  assert.equal(item.basis,'reference');
  assert.equal(item.links[0].title,'Product.name');
  assert.equal(item.links[0].table,'product_product');
  assert.deepEqual(item.links[0].deltas,[{key:'max_length',before:'250',after:'120'}]);
  assert.deepEqual(item.hits.map(h=>h.id),['productInput','productSave']);
  assert.ok(item.checks.find(k=>k.id==='publishE2E'));
  const projection=projectPatch(project,state);
  assert.deepEqual(projection.pending,[0]);
  for(const id of ['productInput','productSave']){
    const edit=projection.impacts[0].changes.find(d=>d.id===id);
    assert.equal(edit.kind,'modify');
    assert.ok(edit.kinds.includes('unknown'));
    assert.equal(edit.before.output,edit.after.output);
    assert.match(edit.before.contract,/=250$/);
    assert.match(edit.after.contract,/=120$/);
  }
  const text=patchHandoff(project,state,data.nameProof);
  assert.match(text,/名称边界已实测/);
  assert.ok(text.includes('| 121 个字 | 已写入 | INVALID |'));
  assert.ok(!text.includes('尚未确认运行行为'));
  for(const wrong of [{...data.nameProof,patchHash:'0'.repeat(64)},{...data.nameProof,pin:'a'.repeat(40)},
    {...data.nameProof,after:{cases:[]}},undefined]){
    assert.ok(!patchHandoff(project,{...state,nameProof:data.nameProof},wrong).includes('名称边界已实测'));
  }
  assert.ok(text.includes('250 → 120')&&text.includes('uv run pytest'));
  assert.equal(text,readFileSync(join(root,'examples/product-name.md'),'utf8').replaceAll('\r\n','\n'));
});
test('unverified snippets, inserted text and comments do not gain automatic declaration changes',()=>{
  const stale=session(sample.replace('max_length=250','max_length=251'));
  assert.equal(stale.result.unknown,1);
  assert.equal(stale.result.items[0].links,undefined);
  for(const candidate of ['make_field(max_length=120)','models.CharField(max_length=120) # text','models.CharField(max_length=120+5)']){
    const t=session(sample.replace('models.CharField(max_length=120)',candidate)).result.items[0];
    assert.equal(t.links[0].deltas,undefined);
    assert.equal(projectPatch(project,session(sample.replace('models.CharField(max_length=120)',candidate))).impacts[0].changes[0].kind,'unknown');
  }
  const onlyContext=sample.replace('-    name = models.CharField(max_length=250)','     name = models.CharField(max_length=250)').replace('@@ -184,7 +184,7','@@ -184,7 +184,8');
  assert.equal(session(onlyContext).result.items[0].links,undefined);
});
test('multi-line declaration, nested API input, migrations and transaction scopes map by their own evidence',()=>{
  const multi=single('saleor/product/models.py',185);
  assert.equal(multi.result.items[0].links[0].field,'Product.product_type');
  const name=data.interfaces.inputs.ProductCreateInput.fields.find(f=>f.name==='name');
  const api=single(data.interfaces.file,name.line);
  assert.ok(api.result.items[0].links.some(l=>l.op==='productCreate'&&l.field==='Product.name'));
  const migrate=single('saleor/discount/migrations/0072_promotionrule_variants_dirty.py',16);
  assert.ok(migrate.result.items[0].links.some(l=>l.column==='variants_dirty'&&l.kind==='migration'));
  const lock=single('saleor/warehouse/lock_objects.py',5);
  assert.ok(lock.result.items[0].links.some(l=>l.kind==='lock'&&l.path==='transaction'&&l.group==='create'));
  assert.ok(lock.result.items[0].hits.some(h=>h.chain==='checkout'&&h.id==='allocate'));
  assert.ok(lock.result.items[0].checks.some(t=>t.id==='stockFailure'));
});
test('test-only and lint edits find evidence but do not claim a business outcome',()=>{
  const ref=data.quality.tests.productCreate.refs[1];
  const change=single(ref.file,ref.line);
  assert.equal(change.result.items[0].links[0].kind,'test');
  assert.equal(change.result.items[0].hits.length,0);
  assert.equal(projectPatch(project,change).impacts.length,0);
  const r=data.quality.rules[0].refs[0];
  const rule=single(r.file,r.line);
  assert.equal(rule.result.items[0].links[0].kind,'rule');
  assert.equal(rule.result.items[0].hits.length,0);
});
test('a changed exception line maps to its actual branch and preserves the triggering condition in handoff',()=>{
  const complete='saleor/checkout/complete_checkout.py';
  for(const [file,line,branches] of [
    ['saleor/warehouse/availability.py',344,['earlyShort']],
    ['saleor/warehouse/management.py',198,['short']],
    ['saleor/warehouse/availability.py',538,['earlyQuota']],
    ['saleor/warehouse/management.py',906,['quotaShort']],
    [complete,1048,['precheckError']],
    [complete,1216,['stockError']],
    [complete,1848,['precheckError','stockError']],
    [complete,1958,['inactive']]
  ]){
    const change=single(file,line),item=change.result.items[0];
    const links=item.links.filter(l=>l.kind==='branch'&&l.steps[0].chain==='checkout');
    assert.deepEqual(links.map(l=>l.branch).sort(),branches,file+' L'+line);
    const handoff=patchHandoff(project,change).replaceAll('\\','');
    for(const link of links){
      assert.ok(link.incoming.length);
      assert.ok(item.hits.some(h=>h.chain==='checkout'&&h.id===link.steps[0].id));
      for(const trigger of link.incoming){
        assert.ok(handoff.includes(trigger.when)&&handoff.includes(trigger.signal));
      }
    }
    assert.deepEqual(projectPatch(project,change).pending,[0]);
    assert.match(handoff,/待确认片段/);
  }
  const stale=session('diff --git a/'+complete+' b/'+complete+'\n@@ -1048 +1048 @@\n-stale content\n+updated\n');
  assert.equal(stale.result.items[0].links,undefined);
});
