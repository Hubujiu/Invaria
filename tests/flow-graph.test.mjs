import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {graphIndex,flowVisits} from '../lib/flow-graph.mjs';
import {businessFlows} from '../model/flow-catalog.mjs';
import {project} from '../model/saleor.mjs';

const json=path=>JSON.parse(readFileSync(new URL('../'+path,import.meta.url),'utf8'));
const {checkout,prices}=businessFlows;
const observed=json('vendor/saleor-branches.json').cases;

test('all twelve graphs keep their entry, distinct outcomes, directed branches and explicit back edges',()=>{
  // Counts by feature catch accidentally moving a side branch to a different chain.
  const expected={
    publish:[7,6,2,3],cart:[8,8,2,2],checkout:[31,38,12,9],fulfill:[9,8,3,4],
    promotion:[5,4,1,2],prices:[7,7,1,1],coupon:[5,4,1,2],draftCheck:[7,8,4,3],
    draft:[11,12,5,4],reprice:[7,9,3,1],cancel:[6,5,1,2],refund:[8,8,3,3]
  };
  assert.deepEqual(Object.keys(businessFlows).sort(),Object.keys(expected).sort());
  const loops=[];
  for(const chain of project.chains){
    const graph=businessFlows[chain.id],{nodes,incoming,outgoing}=graphIndex(graph);
    assert.equal(graph.pin,project.pin);
    assert.equal(graph.start,chain.steps[0]);
    assert.deepEqual([nodes.size,graph.edges.length,[...outgoing.values()].filter(v=>v.length>1).length,
      graph.nodes.filter(n=>n.terminal).length],expected[chain.id],chain.id);
    for(const step of chain.steps)assert.equal(nodes.get(step).step,step);
    for(const n of nodes.values()){
      assert.ok(chain.steps.includes(n.step)&&n.refs.length,n.id);
      assert.equal(!outgoing.get(n.id).length,!!n.terminal,n.id);
      if(n.owner)assert.ok(graph.operations[n.owner].symbol,n.id);
      for(const e of outgoing.get(n.id)){
        assert.ok(incoming.get(e.to).includes(e));
        assert.ok(e.when.trim()&&e.signal.trim());
        if(e.kind==='loop')loops.push(e.id);
      }
    }
  }
  assert.deepEqual(loops.sort(),['nextBatch-priceBatch','nextLine-pluginLines']);
  assert.deepEqual(json('examples/checkout.flow.json'),JSON.parse(JSON.stringify(checkout)));
});

test('the six request walks distinguish identical error codes by stage, rollback and gateway path',()=>{
  const ix=graphIndex(checkout);
  const stock=checkout.scenarios.filter(s=>s.family==='stock');
  assert.equal(stock.length,6);
  assert.deepEqual(stock.map(s=>s.proof).sort(),observed.map(r=>r.id).sort());
  for(const row of observed){
    const {path,visits,edges}=flowVisits(checkout,row.id,ix);
    assert.equal(path.proof,row.id);
    assert.equal(path.path,row.path);
    assert.ok(visits.has(row.path));
    assert.ok(!visits.has(row.path==='payment'?'transaction':'payment'));
    const early=row.branch==='shortage',race=row.branch==='race',success=row.branch==='success';
    const gateway=row.path==='payment'&&!early;
    assert.equal(visits.has('payPhase'),gateway);
    assert.equal(edges.has('checkoutTotal-payPhase'),gateway);
    assert.equal(edges.has('checkoutTotal-readyOrder'),row.path==='transaction'&&!early);
    assert.equal(visits.has('allocate'),!!row.allocation);
    assert.equal(visits.has('writeAllocation'),success);
    assert.equal(visits.has('orderResult'),row.response.order);
    assert.equal(visits.has('handleShort'),race);
    assert.equal(visits.has('short'),race);
    assert.equal(visits.has('earlyShort'),early);
    assert.equal(visits.has('precheckError'),early);
    assert.equal(visits.has('stockError'),race);
    assert.ok(!edges.has('allocate-preorderAllocate'),'both endpoints visited does not imply a skip');
    if(success){
      assert.deepEqual(path.walk.slice(-3),['writeAllocation','preorderAllocate','orderResult']);
      assert.ok(!visits.has('writePreorder'));
    }else{
      assert.equal(row.response.errors[0].code,'INSUFFICIENT_STOCK');
      assert.deepEqual(path.walk.slice(-3),early?['precheck','earlyShort','precheckError']:['short','handleShort','stockError']);
    }
  }
});

test('replaying two batches counts each visit in order and terminates on a fresh empty read',()=>{
  const run=flowVisits(prices,'two-batches');
  assert.equal(run.path.illustration,true);
  assert.equal(run.path.proof,undefined);
  assert.deepEqual(run.visits.get('priceBatch'),[0,6,12]);
  assert.deepEqual(run.visits.get('nextBatch'),[5,11]);
  assert.deepEqual(run.visits.get('empty'),[13]);
  assert.ok(run.edges.has('nextBatch-priceBatch')&&run.edges.has('priceBatch-empty'));
  assert.equal(flowVisits(prices,'missing').visits.size,0);
});

test('a shared checkout node cannot bridge incompatible payment paths in either direction',()=>{
  for(const path of ['payment','transaction']){
    const copy=structuredClone(checkout);
    const run=copy.scenarios.find(s=>s.id===path+'-success');
    const other=copy.scenarios.find(s=>s.branch==='success'&&s.path!==path);
    run.walk=[...run.walk.slice(0,7),...other.walk.slice(7)];
    assert.throws(()=>graphIndex(copy),/impossible scenario/);
  }
  const copy=structuredClone(checkout);
  copy.edges.find(e=>e.id==='checkoutTotal-payPhase').path='transaction';
  assert.throws(()=>graphIndex(copy),/path|route/i);
});

test('broken routes, ambiguous guards, missing evidence classification and closed loops fail early',()=>{
  const invalid=(graph,edit,pattern)=>{
    const copy=structuredClone(graph);
    edit(copy);
    assert.throws(()=>graphIndex(copy),pattern);
  };
  invalid(checkout,g=>g.edges[0].to='absent',/invalid edge/);
  invalid(checkout,g=>g.edges[1].when=g.edges[0].when,/ambiguous guards/);
  invalid(checkout,g=>g.nodes.find(n=>n.id==='short').owner='unknown',/missing operation/);
  invalid(checkout,g=>g.scenarios[0].walk.pop(),/incomplete scenario/);
  invalid(checkout,g=>g.scenarios[0].illustration=true,/proof|illustration/);
  invalid(checkout,g=>g.scenarios[0].focus='waitAction',/focus/);
  invalid(checkout,g=>g.edges[0].signal='',/signal/);
  invalid(prices,g=>delete g.scenarios[0].illustration,/proof|illustration/);
  invalid(prices,g=>g.edges.find(e=>e.kind==='loop').kind='main',/cycle/);
  invalid(prices,g=>{
    g.nodes=g.nodes.filter(n=>n.id!=='empty');
    g.edges=g.edges.filter(e=>e.to!=='empty');
  },/no reachable outcome/);
});
