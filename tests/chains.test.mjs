import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync,existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { root,sha } from '../lib/repository.mjs';
import { compareChains,analyzeReview,routeDelta } from '../lib/chains.mjs';
import { project,enrichReviews } from '../model/saleor.mjs';

const read=path=>readFileSync(join(root,path));
const snapshot=JSON.parse(gunzipSync(read('vendor/saleor-index.json.gz')));
const data=JSON.parse(read('vendor/saleor-changes.json'));
const records=enrichReviews(data);
const step=(id,rest={})=>({id,label:id,...rest});
const series=ids=>ids.split(' ').map(id=>step(id));

test('insertion, removal, explicit replacement and reordering have different meanings',()=>{
  const base=series('checkout reserve pay');
  const added=compareChains(base,series('checkout member reserve pay'));
  assert.deepEqual(added.affected,['member']);
  assert.equal(added.changes.find(r=>r.id==='reserve').to,3);
  assert.deepEqual(added.rows[1],{type:'lanes',left:[],right:['member']});
  const removed=compareChains(base,series('checkout pay'));
  assert.deepEqual(removed.kinds,['remove']);
  assert.deepEqual(removed.rows[1].left,['reserve']);
  const replace=compareChains(base,series('checkout allocate pay'),{replacements:{reserve:'allocate'}});
  assert.deepEqual(replace.kinds,['replace']);
  assert.equal(replace.changes.at(-1).pair,'reserve');
  const moved=compareChains(base,series('reserve checkout pay'));
  assert.equal(moved.affected.length,1);
  assert.deepEqual(moved.kinds,['move']);
  assert.equal(moved.rows.filter(r=>r.type==='lanes').length,2);
  assert.throws(()=>compareChains(base,base,{replacements:{pay:'checkout'}}));
  assert.throws(()=>compareChains(base,[step('pay'),step('pay')]),/unique/);
});
test('a condition, query, output, timing or side effect can change at a stable step',()=>{
  const old=step('loyalty',{condition:'rank > 2',input:'rank',output:'deny',effect:'log',timing:'before',implementation:'SQL',rule:'standard'});
  const next={...old,condition:'rank >= 2',output:'allow',effect:'notify',timing:'after',implementation:'ORM'};
  const diff=compareChains([old],[next]);
  assert.deepEqual(diff.categories,['behavior']);
  assert.deepEqual(diff.changes[0].fields,['condition','output','effect','timing','implementation']);
  assert.equal(diff.rows[0].type,'shared');
  const policy=compareChains([old],[{...old,rule:'weaker'}]);
  assert.deepEqual(policy.categories,['policy']);
  const refiled=compareChains([old],[{...old,file:'src/new.py',label:'tier'}]);
  assert.deepEqual(refiled.categories,['location']);
  assert.deepEqual(refiled.kinds,['relocate','renamed']);
  assert.deepEqual(compareChains([old],[{...old,line:88}]).affected,[]);
});
test('branches and mixed edits are retained beside the shared trunk',()=>{
  const before=[{id:'low',target:'deny',guard:'<2'}],after=[{id:'low',target:'manual',guard:'<3'},{id:'err',target:'retry',mode:'async'}];
  assert.deepEqual(routeDelta(before,after).map(e=>e.kind),['modify','add']);
  assert.deepEqual(routeDelta(after,before).map(e=>e.kind),['modify','remove']);
  const d=compareChains([step('check',{routes:before})],[step('check',{routes:after,exception:'retry'})]);
  assert.deepEqual(d.categories,['structure','behavior']);
  assert.deepEqual(d.changes[0].kinds,['branch','modify']);
  assert.equal(d.changes[0].edges[1].after.target,'retry');
});
test('alignment scales and preserves every occurrence on both sides',()=>{
  const original=Array.from({length:24000},(_,i)=>step('op'+i));
  const updated=[step('a'),...original.slice(0,999),...original.slice(1000),step('b')];
  const d=compareChains(original,updated);
  assert.deepEqual(d.affected,['a','op999','b']);
  for(const [key,values] of [['left',original],['right',updated]]){
    const projected=d.rows.flatMap(row=>row.type==='lanes'?row[key]:[row.id]);
    assert.deepEqual(projected,values.map(v=>v.id));
  }
});
test('shared impacts, deliberately narrowed scope and unclassified inputs are explicit',()=>{
  const p={steps:{a:step('a'),shared:step('shared'),b:step('b')},
    chains:[{id:'x',steps:['a','shared']},{id:'y',steps:['b','shared']}]};
  const review={edits:{shared:{before:{output:'rejected'},after:{output:'ok'},patches:[{path:'s.py'}]}}};
  const changed=analyzeReview(p,review,['s.py','unknown.py']);
  assert.deepEqual(changed.impacts.map(i=>i.chain),['x','y']);
  assert.deepEqual(changed.uncovered,['unknown.py']);
  assert.ok(changed.categories.includes('unknown'));
  review.edits.shared.only=['y'];
  assert.deepEqual(analyzeReview(p,review).impacts.map(i=>i.chain),['y']);
  assert.deepEqual(analyzeReview(p,{edits:{b:{touched:true}}}).categories,['unknown']);
  assert.deepEqual(analyzeReview(p,{edits:{bad:{unknown:true}}}).categories,['unknown']);
});
test('catalog citations, including statement spans, stay bound to the pinned tree',()=>{
  assert.equal(project.pin,snapshot.rev);
  assert.equal(project.chains.length,12);
  const ids=project.chains.flatMap(c=>c.steps);
  assert.equal(new Set(ids).size,59);
  const spans=Object.entries(snapshot.anchors);
  for(const id of ids){
    const s=project.steps[id];
    assert.ok(snapshot.code[s.file].split('\n')[s.line-1].includes(s.match));
    assert.ok(snapshot.anchors[s.file].some(n=>n.id===id&&n.line===s.line));
  }
  for(const [file,items] of spans)for(const item of items){
    assert.ok(item.start<=item.lo&&item.lo<=item.line&&item.line<=item.hi&&item.hi<=item.end,file+':'+item.line);
    assert.ok(snapshot.code[file].split('\n')[item.start-1].includes(item.symbol));
  }
});
test('seven commits and one scenario generate consistent roles and provenance',()=>{
  const evaluate=id=>{
    const r=records.find(r=>r.id===id);
    const d=analyzeReview(project,r,r.record.files);
    assert.deepEqual(d.uncovered,[]);
    assert.ok(d.impacts.find(p=>p.chain===r.primary).affected.includes(r.focus));
    return d;
  };
  assert.equal(records.length,8);
  assert.deepEqual(evaluate('stock').impacts.map(p=>p.chain),['draftCheck','draft']);
  assert.deepEqual(evaluate('tax').impacts.map(p=>p.chain),['checkout','reprice']);
  assert.deepEqual(evaluate('cart').categories,['structure','behavior']);
  assert.deepEqual(evaluate('filter').categories,['behavior']);
  assert.deepEqual(evaluate('promotion').impacts[0].kinds,['remove']);
  assert.deepEqual(evaluate('notify').impacts[0].kinds,['add']);
  assert.deepEqual(evaluate('lint').categories,['policy']);
  const scene=evaluate('race');
  assert.deepEqual(scene.categories,['scenario']);
  assert.deepEqual(scene.impacts[0].before,scene.impacts[0].after);
  const r=records.find(v=>v.id==='race');
  assert.equal(r.record.base,r.record.head);
  assert.equal(r.record.base,data.records.cart.base);
  assert.equal(r.record.files.length,0);
  assert.deepEqual(data.records.cart.probe.head.rows.map(x=>x.update),[true,false,false,false,true]);
  assert.deepEqual(data.records.filter.probe.head.rows.map(x=>x.channels.length),[1,2]);
});
test('model evidence comes from these exact source and configuration bytes',()=>{
  const reports=JSON.parse(read('vendor/cart-model.json'));
  for(const run of Object.values(reports)){
    for(const [file,hash] of Object.entries(run.inputs))assert.equal(sha(read('model/'+file)),hash);
    assert.ok(run.log.includes(run.distinct+' distinct states'));
  }
  assert.equal(reports.Snapshot.status,'fail');
  assert.equal(reports.Rematch.status,'pass');
  assert.deepEqual(reports.Snapshot.trace.map(t=>[t.client,t.lines,t.units]),[['',0,0],['A',0,0],['B',0,0],['A',1,2],['B',2,4]]);
  assert.equal(reports.Rematch.trace.length,0);
});
const repo=join(root,'output/sources/saleor');
test('all 28 displayed patches are the complete pinned Git diffs',{skip:!existsSync(join(repo,'.git'))},()=>{
  const git=(...args)=>execFileSync('git',['--no-replace-objects',...args],{cwd:repo,encoding:'utf8',windowsHide:true}).replaceAll('\r\n','\n');
  for(const r of Object.values(data.records)){
    assert.equal(git('rev-parse',r.head+'^').trim(),r.base);
    const patch=git('diff','--no-renames','--no-color','--no-ext-diff','--no-textconv','-U3',r.base,r.head);
    assert.equal(sha(patch),sha(r.files.map(f=>f.patch).join('')),r.head);
  }
  const historic=project.steps.productIds;
  assert.ok(git('show',data.records.promotion.base+':'+historic.file).split('\n')[historic.line-1].includes(historic.match));
});
