import test from 'node:test';
import assert from 'node:assert/strict';
import { project } from '../model/saleor.mjs';
import { projectPatch } from '../lib/projection.mjs';
import { noteBundle,reattachNotes,normalizeImpactNote } from '../lib/impact.mjs';

const simple={chain:'draft',id:'stock',before:'old',after:'new'};
const note=data=>({...simple,...data});
const hit=(chain,id)=>({chain,id});
const frag=(hits,i)=>({fileIndex:0,hunkIndex:i,path:'f',hits,basis:hits.length?'statement':'unknown'});
const session=(...ops)=>({notes:Object.fromEntries(ops.map((n,i)=>[i,n]).filter(([,n])=>n)),
  files:[{path:'f',hunks:ops.map((v,i)=>({header:'@@'+i}))}],
  fingerprint:'a'.repeat(64),result:{pin:project.pin,items:ops.map((n,i)=>frag(i===0?[hit('draft','stock'),hit('draftCheck','stock')]:[],i))}});
const generate=(...ops)=>projectPatch(project,session(...ops));
const path=(...ops)=>generate(...ops).impacts[0];
const diff=(p,id)=>p.changes.find(x=>x.id===id);
const ids=nodes=>nodes.map(n=>n.id);
const chain=project.chains.find(t=>t.id==='draft');
test('the provisional graph keeps uncertain locations and unlocated fragments without invented outputs',()=>{
  const review=generate(null,null);
  assert.equal(review.impacts.length,2);
  assert.deepEqual(review.pending,[0,1]);
  for(const p of review.impacts){
    assert.deepEqual(p.before,p.after);
    assert.deepEqual(p.affected,['stock']);
    assert.equal(diff(p,'stock').kind,'unknown');
  }
  assert.equal(review.evidence,'尚未验证');
  assert.equal(generate().impacts.length,0);
});
test('internal, policy and branch changes propagate only to the chosen scope',()=>{
  assert.equal(generate(simple).impacts.length,1);
  const r=generate(note({field:'output',shared:true}),note({kind:'policy'}),note({kind:'branch'}));
  assert.equal(r.impacts.length,2);
  assert.deepEqual(diff(r.impacts[0],'stock').fields,['output']);
  const d=diff(r.impacts[1],'stock');
  assert.deepEqual(d.fields,['output','rule']);
  assert.deepEqual(d.kinds,['branch','modify','policy']);
  assert.deepEqual([d.edges[0].before.target,d.edges[0].after.target],['old','new']);
  assert.deepEqual(r.impacts[1].edits.stock.patches.map(p=>p.find),['@@0','@@1','@@2']);
  assert.equal(r.impacts[1].edits.stock.notes.length,3);
  assert.ok(!r.pending.length);
  assert.notEqual(project.steps.stock.output,'new');
});
test('insertion, removal, replacement and explicit moves align by original anchor',()=>{
  const alter=path(note({kind:'add',side:'before',label:'first'}),note({kind:'add',side:'before',label:'second'}),
    note({kind:'remove',id:'notify'}),note({kind:'replace',label:'notify later',id:'draftEvent'}));
  assert.deepEqual(ids(alter.before),chain.steps);
  assert.deepEqual(ids(alter.after),['draftInput','validateLines','patchNode0','patchNode1','stock','draftSave','draftAllocate','patchNode3']);
  assert.equal(diff(alter,'stock').kind,'same');
  assert.equal(diff(alter,'notify').kind,'remove');
  assert.equal(diff(alter,'patchNode3').pair,'draftEvent');
  for(const [target,side] of [['draftInput','after'],['draftSave','after'],['notify','before']]){
    const p=path(note({kind:'move',target,side}));
    assert.deepEqual(p.affected,['stock']);
    assert.equal(diff(p,'stock').kind,'move');
    assert.equal(ids(p.after).indexOf('stock'),ids(p.after).indexOf(target)+(side==='before'?-1:1));
  }
});
test('malformed or conflicting operations cannot enter a diagram or overwrite notes',()=>{
  for(const invalid of [{kind:'pass'},{kind:'move',target:'stock'},{kind:'move',target:'validateLines',side:'after'},
    {kind:'add',label:' '},{kind:'replace',label:'x'.repeat(61)},{kind:'modify',field:'__proto__'}]){
    assert.throws(()=>normalizeImpactNote(project,note(invalid)));
  }
  assert.throws(()=>generate(note({kind:'remove'}),simple));
  assert.throws(()=>generate(note({kind:'move',target:'notify'}),note({kind:'add',label:'A'})));
  const existing=session(note({kind:'add',side:'before',label:'A'}));
  const bundle=noteBundle(existing);
  assert.deepEqual(reattachNotes(project,session(null),bundle),existing.notes);
  assert.throws(()=>reattachNotes(project,session(simple),bundle),/未覆盖/);
  assert.throws(()=>projectPatch({...project,pin:'stale'},existing),/快照/);
});
