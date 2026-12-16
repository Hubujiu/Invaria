import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {sha} from '../lib/repository.mjs';
import {flowVisits,graphIndex} from '../lib/flow-graph.mjs';
import {businessFlows} from '../model/flow-catalog.mjs';
import {extensions,pg,verifyCheckoutProofs} from '../scripts/domain-data.mjs';

const {branchProof:stock,checkoutExits:report}=extensions;
const graph=businessFlows.checkout;
const read=path=>readFileSync(new URL('../'+path,import.meta.url));
const find=id=>report.cases.find(v=>v.id===id);
const paymentExits=['inactive','confirm','refunding','missing-before','missing-after'];
const errors=r=>r.response.errors.map(e=>[e.field,e.code]);

test('checkout exits are separate reproducible observations from the same pinned GraphQL request',()=>{
  assert.equal(report.pin,graph.pin);
  assert.equal(report.runner,'scripts/prove-checkout-exits.py');
  assert.deepEqual(report.helpers,{[stock.runner]:stock.runnerHash,...stock.helpers});
  for(const [file,hash] of Object.entries({[report.runner]:report.runnerHash,...report.helpers})){
    assert.equal(sha(read(file).toString().replaceAll('\r\n','\n')),hash,file);
  }
  assert.deepEqual([report.engine,report.migrations,report.endpoint,report.request],
    [pg.engine,pg.migrations,'/graphql/',extensions.interfaces.ops.checkoutComplete.request]);
  assert.match(report.scope,/模拟网关.*无实际资金.*ORM 预置/);
  assert.doesNotMatch(JSON.stringify(report),/postgres(?:ql)?:\/\/|127\.0\.0\.1|password|secret_key|@example\.test|Q2hlY2tvdXQ6/i);
  const pack=JSON.parse(gunzipSync(read('vendor/saleor-sources.json.gz')));
  const refs=report.cases.flatMap(r=>r.source);
  assert.deepEqual(Object.keys(report.inputs).sort(),[...new Set(refs.map(r=>r.file))].sort());
  for(const [file,hash] of Object.entries(report.inputs)){
    assert.equal(sha(pack.code[file]),hash,file);
    const lines=pack.code[file].split('\n');
    for(const ref of refs.filter(r=>r.file===file)){
      assert.ok(ref.label&&ref.match);
      assert.equal(lines[ref.line-1].trim(),ref.match,file+'#L'+ref.line);
    }
  }
});

test('each checkout walk has one receipt and together they traverse every modeled edge',()=>{
  verifyCheckoutProofs(graph,stock,report);
  const ix=graphIndex(graph),vertices=new Set(),edges=new Set();
  assert.equal(stock.cases.length,6);
  assert.equal(report.cases.length,16);
  const counts={};
  for(const r of [...stock.cases,...report.cases]){
    const v=flowVisits(graph,r.id,ix);
    assert.equal(r.id,v.path.proof);
    const {walk,family,focus}=v.path;
    counts[family]=(counts[family]||0)+1;
    assert.ok(v.visits.has(focus));
    for(const id of walk)vertices.add(id);
    for(const id of v.edges)edges.add(id);
    assert.equal(v.visits.has('paymentChoice'),!r.entry);
    assert.equal(v.visits.has('payPhase'),r.trace.includes('reserve'));
    assert.equal(v.visits.has('payRefresh'),r.trace.includes('gateway')&&!r.trace.includes('deactivatePayment'));
    assert.equal(v.visits.has('allocate'),r.trace.includes('allocateStocks'));
    assert.equal(v.visits.has('writeAllocation'),r.trace.includes('insertAllocation'));
    assert.equal(v.visits.has('writePreorder'),r.trace.includes('insertPreorder'));
    assert.equal(v.visits.has('orderResult'),r.trace.includes('orderCreated'));
    assert.equal(v.visits.has('already'),!!r.entry&&r.response.order);
    assert.equal(v.visits.has('waitAction'),r.response.confirmationNeeded);
    assert.equal(v.visits.has('stockError')||v.visits.has('precheckError'),!!r.failure);
    assert.equal(v.visits.has('stockError'),r.trace.includes('rollbackSavepoint'));
    assert.ok(!r.trace.includes('decreaseStock'));
  }
  assert.deepEqual(counts,{stock:6,payment:5,preorder:7,entry:4});
  assert.deepEqual(vertices,new Set(ix.nodes.keys()));
  assert.deepEqual(edges,new Set(graph.edges.map(e=>e.id)));
});

test('build rejects misbound, duplicated or missing receipts and misleading outcomes',()=>{
  for(const edit of [
    p=>p.cases.pop(),p=>p.cases.push(p.cases[0]),p=>p.request+=' mutation',
    p=>p.cases.find(r=>r.id==='payment-confirm').response.confirmationNeeded=false,
    p=>{const r=p.cases.find(r=>r.id==='payment-quota-race');r.trace=r.trace.filter(e=>e!=='insertAllocation')},
    p=>p.cases.find(r=>r.id==='entry-channel').after.orderCount=0,
    p=>p.cases.find(r=>r.id==='entry-missing').entry.checkoutFound=true,
    p=>p.cases.find(r=>r.id==='transaction-preorder').response.order=false
  ]){
    const copy=structuredClone(report);
    edit(copy);
    assert.throws(()=>verifyCheckoutProofs(graph,stock,copy),/checkout|Branch evidence/);
  }
});

test('a repeated checkout returns the original order only on an active channel and never reallocates',()=>{
  const first=find('transaction-mixed'),retry=find('entry-retry'),channel=find('entry-channel');
  for(const r of [retry,channel]){
    assert.equal(r.path,undefined);
    assert.equal(r.entry.previousRequest,first.id);
    assert.equal(r.entry.checkoutFound,false);
    assert.equal(r.entry.orderFound,true);
    assert.deepEqual(r.before,r.after);
    assert.deepEqual(r.before,{...first.after,checkoutLineCount:0,channelActive:r===retry});
    assert.equal(r.response.order,r===retry);
    assert.deepEqual(errors(r),r===retry?[]:[['channel','CHANNEL_INACTIVE']]);
    assert.deepEqual(r.trace,['entry','checkoutMissing','entryLookup',...(r===channel?['graphqlErrors']:[]),'response']);
  }
  const missing=find('entry-missing'),empty=find('entry-empty');
  assert.equal(missing.entry.orderFound,false);
  assert.deepEqual(errors(missing),[['id','NOT_FOUND']]);
  assert.match(missing.response.errors[0].message,/<checkout-id>$/);
  assert.deepEqual(errors(empty),[['lines','NO_LINES']]);
  assert.deepEqual(empty.entry,{checkoutFound:true,orderFound:null,lineCount:0,unavailableCount:0,previousRequest:null});
  assert.deepEqual(empty.trace,['entry','checkoutFound','readLines','graphqlErrors','response']);
  for(const r of [missing,empty]){
    assert.deepEqual(r.before,r.after);
    assert.equal(r.after.orderCount,0);
    assert.equal(r.after.checkoutExists,r===empty);
    assert.ok(!r.trace.includes('gateway'));
  }
});

test('inactive payment, required action, refund in progress and missing checkout have distinct early returns',()=>{
  for(const branch of paymentExits){
    const r=find('payment-'+branch),removed=branch.startsWith('missing-');
    assert.equal(r.response.order,false);
    assert.equal(r.response.confirmationNeeded,branch==='confirm');
    assert.deepEqual(errors(r),branch==='inactive'?[[null,'INACTIVE_PAYMENT']]:[]);
    assert.deepEqual(r.precheck,{requested:2,available:7,passed:true});
    assert.equal(r.failure,null);
    assert.equal(r.allocation,null);
    assert.equal(r.after.orderCount,0);
    assert.equal(r.after.reservationQuantity,removed?0:2);
    assert.equal(r.after.checkoutExists,!removed);
    assert.equal(r.after.paymentActive,branch!=='inactive');
    assert.equal(r.after.pendingRefunds,branch==='refunding'?1:0);
    assert.equal(r.trace.includes('refundOrVoidRequested'),branch==='inactive');
    assert.equal(r.trace.includes('gateway'),branch!=='missing-before');
    assert.equal(r.lookupFound,removed?false:null);
    assert.equal(r.refundOngoing,branch==='refunding'?true:null);
    if(removed)assert.deepEqual(r.trace.slice(-4),['checkoutRemoved','lookupOrder','commit','response']);
  }
  assert.deepEqual(find('payment-confirm').postPayment,{order:false,actionRequired:true,actionData:{step:'verify'}});
  assert.deepEqual(find('payment-refunding').postPayment,{order:false,actionRequired:false,actionData:{}});
});

test('preorder precheck distinguishes the two limits and pure preorder skips ordinary stock allocation',()=>{
  for(const branch of ['channel-limit','global-limit']){
    const r=find('transaction-'+branch);
    assert.deepEqual(r.before,r.after);
    assert.deepEqual(r.quotaCheck,{requested:2,channel:branch==='channel-limit'?1:7,
      globalAvailable:branch==='global-limit'?1:7,passed:false});
    assert.deepEqual(errors(r),[[null,'INSUFFICIENT_STOCK']]);
    assert.equal(r.failure.availableQuantity,1);
    assert.equal(r.quotaResult,null);
    assert.deepEqual(r.trace,['transaction','insertOrder','insufficientStock','quotaFailed','failureHandler',
      'rollback','toValidationError','graphqlErrors','response']);
  }
  const pure=find('transaction-preorder');
  assert.equal(pure.allocation,null);
  assert.ok(pure.trace.includes('allocateStocks')&&!pure.trace.includes('lockStock'));
  assert.equal(pure.after.allocationCount,0);
  assert.equal(pure.after.preorderCount,1);
  assert.equal(pure.after.preorderQuantity,2);
  assert.equal(pure.after.quantityAllocated,0);
  assert.equal(pure.after.orderLineCount,1);
});

test('a failed quota allocation rolls back the ordinary writes but preserves prior commits',()=>{
  for(const path of ['transaction','payment']){
    const success=find(path+'-mixed'),race=find(path+'-quota-race');
    for(const r of [success,race]){
      assert.deepEqual(r.allocation.allocations,[2]);
      assert.equal(r.allocation.lockState,'55P03');
      assert.equal(r.quotaResult.lockState,'55P03');
      assert.equal(r.before.channelLimit,7);
      assert.equal(r.after.quantity,7);
      assert.equal(r.after.quotaReserved,0);
      const start=r.trace.indexOf('insertAllocation');
      assert.ok(start>=0);
      assert.deepEqual(r.trace.slice(start,start+3),['insertAllocation','updateAllocated','allocatePreorders']);
    }
    assert.equal(success.after.orderCount,1);
    assert.equal(success.after.orderLineCount,2);
    assert.equal(success.after.quantityAllocated,2);
    assert.equal(success.after.preorderQuantity,2);
    assert.equal(success.after.checkoutExists,false);
    assert.deepEqual(race.quotaResult,{channel:1,globalAvailable:null,allocated:null,shortage:1,lockState:'55P03'});
    const start=race.trace.indexOf('quotaCommitted');
    assert.deepEqual(race.trace.slice(start,start+5),
      ['quotaCommitted','lockQuota','quotaRejected','insufficientStock','rollbackSavepoint']);
    for(const k of ['orderCount','orderLineCount','quantityAllocated','allocationCount','preorderCount'])
      assert.equal(race.after[k],0,k);
    assert.equal(race.after.channelLimit,1);
    assert.equal(race.after.checkoutExists,true);
    assert.equal(race.after.reservationQuantity,path==='payment'?2:0);
    assert.equal(race.after.preorderStockReserved,path==='payment'?2:0);
    assert.equal(race.trace.includes('refundOrVoidRequested'),path==='payment');
    assert.equal(race.failure.availableQuantity,1);
    assert.deepEqual(errors(race),[[null,'INSUFFICIENT_STOCK']]);
  }
});
