import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {businessFlows} from '../model/flow-catalog.mjs';

const read=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8').replaceAll('\r\n','\n');
const script=read('index.html').split(/<script[^>]*>/).at(-1).split('</script>')[0];
// Exercise the offline artifact, including its real event dispatcher and URL codec.
// The browser suite also checks the DOM, actual clicks, focus and history.
const boot=new Function('document','innerWidth',script.split('// A reload must not turn')[0]+`
  render=syncUrl=focusCatalog=scrollDomainCard=()=>{};
  const files=new Map();
  download=(name,data)=>files.set(name,data);
  return {DATA,B,lens,unpackIndex,setCatalog,catalogHash,saleorPage,dispatchCatalog,stepGroup,getChain,files};
`);
async function view(){
  const v=boot({addEventListener(){},querySelector:q=>q.includes('meta')?{content:'offline'}:null},1440);
  await v.unpackIndex();
  return v;
}
function reopen(v){
  const hash=v.catalogHash();
  v.setCatalog('chain','publish');
  v.setCatalog(...hash.split('/').slice(1));
  assert.equal(v.catalogHash(),hash);
}
function position(v,vertex,scenario='',visit=-1){
  assert.deepEqual([v.lens.vertex,v.lens.scenario,v.lens.visit],[vertex,scenario,visit]);
}
test('every offline graph renders all directed edges and opens every vertex at its own URL',async()=>{
  const v=await view();
  for(const f of ['business','branch-details','domain','methods','quality','linked-impact']){
    assert.ok(script.includes(read('ui/'+f+'.js')),'Rebuild after changing '+f);
  }
  assert.ok(script.includes(read('lib/flow-graph.mjs').replace(/^export /gm,'')));
  assert.deepEqual(v.DATA.businessFlows,JSON.parse(JSON.stringify(businessFlows)));
  for(const g of Object.values(businessFlows)){
    for(const node of g.nodes){
      v.setCatalog('chain',g.id,node.step,'branch~'+node.id);
      reopen(v);
      position(v,node.id);
      const html=v.saleorPage();
      assert.doesNotMatch(html,/undefined|NaN|\[object Object\]/,g.id+'/'+node.id);
      assert.ok(html.includes('<h2>'+node.label+'</h2>'));
      assert.deepEqual([...html.matchAll(/data-edge="([^"]+)"/g)].map(m=>m[1]),g.edges.map(e=>e.id));
      assert.deepEqual([...html.matchAll(/class="fl-card [^"]*current[^"]*" data-vertex="([^"]+)"/g)].map(m=>m[1]),[node.id]);
    }
  }
});

test('branch detail, operation, transaction, evidence and tests preserve the visit through reloads',async()=>{
  const v=await view();
  v.setCatalog('chain','checkout','allocate','branch~short~payment-race~13~payment');
  const hash=v.catalogHash();
  for(const action of ['dm-method:allocate','dm-tab:tx','dm-group:create:evidence','dm-tests:allocate','dm-tab:api']){
    v.dispatchCatalog(action);
    reopen(v);
    position(v,'short','payment-race',13);
    assert.equal(v.lens.path,'payment');
    assert.match(v.saleorPage(),/返回库存不足 · 第 14 步/);
    if(action==='dm-method:allocate')assert.match(v.saleorPage(),/warehouse.management.allocate_stocks/);
    if(action==='dm-group:create:evidence')assert.equal(v.lens.evidence,true);
    v.dispatchCatalog('dm-tab:summary');
    assert.equal(v.catalogHash(),hash);
  }
});

test('a condition link can only keep proof for the exact consecutive pair of this visit',async()=>{
  const v=await view();
  v.setCatalog('chain','checkout','checkoutTotal','branch~checkoutTotal~payment-success~6~payment');
  v.dispatchCatalog('flow-edge:checkoutTotal-readyOrder');
  position(v,'readyOrder');
  assert.equal(v.lens.path,'transaction');
  assert.doesNotMatch(v.saleorPage(),/这次请求的结果/);
  reopen(v);
  v.dispatchCatalog('flow-edge:checkoutTotal-readyOrder:back');
  assert.equal(v.lens.path,'transaction');
  position(v,'checkoutTotal');
  v.dispatchCatalog('flow-edge:checkoutTotal-payPhase');
  assert.equal(v.lens.path,'payment');
  v.dispatchCatalog('flow-run:payment-success:allocate');
  v.dispatchCatalog('flow-edge:allocate-preorderAllocate');
  position(v,'preorderAllocate');
  assert.equal(v.lens.path,'payment');
  v.dispatchCatalog('flow-run:transaction-success:readyOrder');
  v.dispatchCatalog('flow-edge:refundCheck-readyOrder:back');
  position(v,'refundCheck');
  assert.equal(v.lens.path,'payment');
});

test('the loop retains the second trip on an edge, a tab round trip and a browser reload',async()=>{
  const v=await view();
  v.setCatalog('chain','prices','priceEvent','branch~nextBatch~two-batches~11');
  for(const [action,id,i] of [
    ['flow-edge:nextBatch-priceBatch','priceBatch',12],
    ['flow-view:tx','priceBatch',12],['flow-view:map','priceBatch',12],
    ['flow-edge:nextBatch-priceBatch:back','nextBatch',11],
    ['flow-visit:6','priceBatch',6],['flow-edge:priceBatch-priceScope','priceScope',7]
  ]){
    v.dispatchCatalog(action);
    reopen(v);
    position(v,id,'two-batches',i);
    assert.doesNotMatch(v.saleorPage(),/实测路径/);
  }
  v.dispatchCatalog('flow-visit:6');
  v.dispatchCatalog('flow-edge:priceBatch-empty');
  position(v,'empty');
});

test('branch choices keep source evidence separate from a specific receipt and preserve the point of entry',async()=>{
  const v=await view();
  for(const node of ['already','invalid','inactive','concurrent','waitAction','refundPending','earlyQuota','quotaShort','writePreorder','writeAllocation']){
    const {step}=businessFlows.checkout.nodes.find(n=>n.id===node);
    v.setCatalog('chain','checkout',step,'branch~'+node);
    const html=v.saleorPage();
    assert.doesNotMatch(html,/class="fl-evidence"/);
    assert.match(html,/可对照的实测请求/);
    v.dispatchCatalog('dm-tests:'+step);
    const tests=v.saleorPage();
    assert.doesNotMatch(tests,/undefined|NaN|\[object Object\]/);
    for(const scenario of businessFlows.checkout.scenarios){
      const action='data-act="flow-run:'+scenario.id+':'+node+'"';
      assert.equal(tests.includes(action),scenario.walk.includes(node),action);
      assert.equal(html.includes(action),scenario.walk.includes(node),action);
    }
    v.dispatchCatalog('dm-tab:summary');
    position(v,node);
  }
  for(const id of ['precheckError','handleShort','stockError']){
    const {step}=businessFlows.checkout.nodes.find(n=>n.id===id);
    v.setCatalog('chain','checkout',step,'branch~'+id);
    assert.doesNotMatch(v.saleorPage(),/class="fl-evidence"/);
    assert.match(v.saleorPage(),/普通库存.*预购/);
    v.dispatchCatalog('flow-run:payment-'+(id==='precheckError'?'shortage':'race')+':'+id);
    assert.match(v.saleorPage(),/class="fl-evidence"/);
  }
});

test('every checkout replay keeps its exact focus and receipt when moving among projections',async()=>{
  const v=await view();
  const c=v.getChain('checkout');
  v.setCatalog('chain','checkout','submit');
  for(const s of businessFlows.checkout.scenarios){
    v.dispatchCatalog('flow-run:'+s.id);
    reopen(v);
    const i=s.walk.indexOf(s.focus),route=v.catalogHash();
    position(v,s.focus,s.id,i);
    const html=v.saleorPage();
    const r=[...v.DATA.branchProof.cases,...v.DATA.checkoutExits.cases].find(r=>r.id===s.proof);
    assert.ok(html.includes('class="fl-evidence"')&&html.includes(r.summary),s.id);
    assert.ok(!/undefined|NaN|\[object Object\]/.test(html),s.id);
    assert.equal(html.includes('<b>order</b><code>null</code>'),!r.response.order,s.id);
    assert.equal(html.includes('<b>errors</b><code>[]</code>'),!r.response.errors.length,s.id);
    assert.ok(html.includes('<b>confirmationNeeded</b><code>'+r.response.confirmationNeeded+'</code>'));
    assert.equal(v.lens.path,s.path||'entry');
    v.dispatchCatalog('flow-view:tx');
    reopen(v);
    const group=v.stepGroup(c);
    if(s.family==='entry'){
      assert.equal(group.id,'request');
      assert.ok(!v.saleorPage().includes('data-act="dm-path:'));
      assert.deepEqual(group.steps,s.walk.filter(id=>c.steps.includes(id)));
      assert.equal(group.locks.length,0);
      assert.equal(group.kind,'outside');
    }
    if(s.focus==='concurrent')assert.equal(group.id,s.id==='payment-missing-before'?'pay':'create');
    v.dispatchCatalog('flow-view:map');
    assert.equal(v.catalogHash(),route);
    for(const tab of ['api','tests','data']){
      v.dispatchCatalog('dm-tab:'+tab);
      reopen(v);
      position(v,s.focus,s.id,i);
      const details=v.saleorPage();
      assert.ok(!/undefined|NaN|\[object Object\]/.test(details),s.id+' '+tab);
      if(tab==='tests'){
        const action='flow-run:'+s.id+':'+s.focus;
        assert.ok(details.includes('data-act="'+action+'"'),action);
        v.dispatchCatalog(action);
      }else v.dispatchCatalog('dm-tab:summary');
      assert.equal(v.catalogHash(),route);
    }
  }
});

test('downloads distinguish an existing order from a new one, no order and retry confirmation',async()=>{
  const v=await view();
  v.setCatalog('chain','checkout','submit');
  for(const action of ['flow-export-proof','flow-export-proof:exits','dm-export-ordering','chain-export:checkout']){
    v.dispatchCatalog(action);
  }
  assert.equal(v.files.get('saleor-checkout-branches.json').cases.length,6);
  assert.equal(v.files.get('saleor-checkout-exits.json').cases.length,16);
  assert.equal(Object.values(v.files.get('saleor-ordering.json').cases).flat().length,24);
  const markdown=[...v.files.values()].find(s=>typeof s==='string');
  const lines=markdown.split('\n').filter(s=>s.includes(' · HTTP 200 · order='));
  assert.equal(lines.length,22);
  assert.equal(lines.filter(s=>s.includes('order=原订单')).length,1);
  assert.equal(lines.filter(s=>s.includes('order=新订单')).length,5);
  assert.equal(lines.filter(s=>s.includes('order=null · confirmationNeeded=true · errors=[]')).length,1);
  assert.equal(lines.filter(s=>s.includes('order=null · confirmationNeeded=false · errors=[]')).length,3);
  assert.equal(lines.filter(s=>s.includes('errors=[INSUFFICIENT_STOCK]')).length,8);
  assert.ok(lines.some(s=>s.includes('入口校验')&&s.includes('errors=[CHANNEL_INACTIVE]')));
  v.setCatalog('standards','runs');
  const html=v.saleorPage();
  assert.match(html,/复跑有波动/);
  assert.match(html,/24 次对照单独计数/);
  assert.ok(html.includes('Windows')&&html.includes('Linux'));
  assert.equal((html.match(/class="run-tile"/g)||[]).length,v.DATA.qualityRuns.history.length+1);
});

test('following a lock in another transaction group does not steal a pending branch or its return link',async()=>{
  const v=await view();
  v.setCatalog('chain','checkout','paymentChoice','branch~waitAction');
  v.dispatchCatalog('flow-view:tx');
  for(const action of ['dm-group:create:0','dm-group:pay:1','dm-group:prepare:evidence']){
    v.dispatchCatalog(action);
    reopen(v);
    position(v,'waitAction');
    assert.equal(v.lens.group,action.split(':')[1]);
    assert.doesNotMatch(v.saleorPage(),/class="chain-step picked"/);
  }
  v.dispatchCatalog('flow-view:map');
  position(v,'waitAction');
  v.setCatalog('chain','checkout','allocate','branch~short~payment-race~13~payment');
  v.dispatchCatalog('flow-view:tx');
  v.dispatchCatalog('dm-path:transaction');
  reopen(v);
  position(v,'short');
  assert.equal(v.lens.path,'transaction');
});
