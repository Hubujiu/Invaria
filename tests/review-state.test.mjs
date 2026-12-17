import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from '../lib/repository.mjs';

// Use the page's actual state and view functions, with only the two Web Storage
// objects and the environment meta tag replaced. No product source is rewritten.
function state() {
  const read=file=>readFileSync(join(root,file),'utf8');
  const store=new Map();
  const webStorage={getItem:key=>store.get(key)??null,setItem:(key,value)=>store.set(key,String(value))};
  const code=['primitives','core','graph','inspector','pages','dialogs','evidence'].map(name=>read('ui/'+name+'.js')).join('\n');
  const reload=read('ui/events.js').split('function resetReview()')[0];
  const view=new Function('DATA','ICONS','document','localStorage','sessionStorage',code+'\n'+reload+
    '\nreturn {S,restoreReview,rememberReview,current,validReport,matchesVersion,gateState,modelDialog,listRun,taskList};');
  return view(JSON.parse(read('vendor/orbit-evidence.json')),JSON.parse(read('vendor/icons.json')),
    {querySelector:()=>({content:'live'})},webStorage,webStorage);
}

test('finishing a task, accepting a plan and marking a review cannot turn a failing run green',()=>{
  const {S,gateState,current,taskList}=state();
  assert.equal(gateState()[3],'fail');
  S.decision.risk=Date.now();
  S.taskStates[current().fingerprint]={review:true};
  assert.ok(taskList().every(t=>t.done));
  assert.equal(gateState()[3],'fail');
});

test('refreshing after an implementation change keeps the old evidence stale',()=>{
  const {S,gateState,restoreReview,rememberReview,current,listRun}=state();
  const previous=listRun('risk',S.report);
  S.rev='fixed';S.previous=previous;S.report=null;
  rememberReview();
  S.report=current().report;S.previous=null;
  restoreReview('fixed');
  assert.equal(gateState()[3],'stale');
  assert.equal(S.report,null);
  assert.equal(S.previous.key,previous.key);
  S.previous=null;S.report=current().report;rememberReview();
  restoreReview('fixed');
  assert.equal(gateState()[3],'pass');
  S.busy=true;rememberReview();S.busy=false;
  restoreReview('fixed');
  assert.equal(gateState()[3],'stale');
});

test('version, rule and schedule identities are required independently of a green total',()=>{
  const {S,restoreReview,current,validReport,gateState}=state();
  restoreReview('fixed');
  const view=current();
  for(const corrupt of [
    r=>r.fingerprint='old',r=>r.commit='other',r=>r.exitCode=1,r=>r.base='different',
    r=>r.results[1]=r.results[0],r=>r.runs[4]=r.runs[3],
    r=>r.runs[1].trace[0].op='commit',r=>r.inputs['spec/rules.json']='other'
  ]){
    const r=structuredClone(view.report);corrupt(r);S.report=r;
    assert.equal(validReport(),null);
    assert.notEqual(gateState()[3],'pass');
  }
  S.report=structuredClone(view.report);S.report.results[0].count=0;
  assert.equal(gateState()[3],'fail');
  S.report=structuredClone(view.report);S.report.gaps.push('src/new.mjs');
  assert.equal(gateState()[3],'fail');
  S.report={...view.report,browser:true};
  assert.equal(gateState()[3],'offline');
  restoreReview('criteria');
  assert.equal(S.report.results.filter(r=>r.status==='pass').length,6);
  assert.equal(gateState()[3],'policy');
});

test('edits to the model or selected configuration cannot inherit a green TLC badge',()=>{
  const {restoreReview,current,modelDialog}=state();
  restoreReview('fixed');
  assert.match(modelDialog('Atomic'),/有限模型通过/);
  current().sources['spec/Atomic.cfg']+='\n';
  assert.doesNotMatch(modelDialog('Atomic'),/有限模型通过/);
  assert.match(modelDialog('Atomic'),/当前模型待验证/);
  assert.match(modelDialog('Stale'),/发现反例/);
  current().sources['spec/Reservation.tla']='';
  assert.match(modelDialog('Stale'),/当前模型待验证/);
  assert.match(modelDialog('Stale'),/重跑基线 TLC/);
});
