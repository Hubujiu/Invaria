// Optional offline browser acceptance for the original Saleor entry point.
// Run node tests/flow.browser.mjs with local Playwright and Chromium. No downloads.
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {gunzipSync} from 'node:zlib';
import {businessFlows} from '../model/flow-catalog.mjs';

let chromium;
try {
  ({chromium}=createRequire(import.meta.url)('playwright'));
} catch (e) {
  if(e.code!=='MODULE_NOT_FOUND'||!e.message.includes("'playwright'"))throw e;
  console.log('SKIP · Install Playwright locally to run the optional Saleor browser checks.');
  process.exit(0);
}
const read=name=>readFileSync(new URL('../'+name,import.meta.url));
const vendor=name=>JSON.parse(read('vendor/saleor-'+name+'.json'));
const html=read('index.html'),checkout=businessFlows.checkout;
const exits=vendor('checkout-exits'),stock=vendor('branches');
const receipts=[...stock.cases,...exits.cases];
const sources=JSON.parse(gunzipSync(read('vendor/saleor-sources.json.gz'))).code;
const executablePath=process.env.INVARIA_CHROMIUM||process.env.CHROMIUM||
  ['/usr/bin/chromium','/usr/bin/google-chrome',chromium.executablePath()].find(existsSync);
if(!executablePath)throw Error('Set INVARIA_CHROMIUM to an installed Chromium executable.');
const browser=await chromium.launch({executablePath,headless:true});
const server=createServer((req,res)=>{
  if(req.method!=='GET'||req.url!=='/'){res.writeHead(404);return res.end();}
  res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
  res.end(html);
});
try {
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  const base='http://127.0.0.1:'+server.address().port+'/';
  const page=await browser.newPage({viewport:{width:1536,height:940},serviceWorkers:'block'});
  const errors=[];
  page.setDefaultTimeout(6500);
  page.on('pageerror',e=>errors.push(e.stack));
  page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
  await page.route('**/*',route=>{
    if(route.request().url()===base)return route.continue();
    errors.push('Unexpected request '+route.request().url());
    return route.abort();
  });
  const find=selector=>page.locator(selector);
  const hash=()=>new URL(page.url()).hash;
  const show=async (route,selector='.fl-card.current')=>{
    await page.goto(base+route);
    await find(selector).first().waitFor();
  };
  const button=action=>'[data-act="'+action+'"]';
  const act=action=>find(button(action)+':visible').first().click();
  const checkFocus=async vertex=>{
    assert.equal(await find('.fl-card.current').getAttribute('data-vertex'),vertex,hash());
    assert.equal(await find('.fl-card.current .fl-hit').getAttribute('aria-pressed'),'true',hash());
  };
  const download=async (action,name,report)=>{
    const [file]=await Promise.all([page.waitForEvent('download'),act(action)]);
    assert.equal(file.suggestedFilename(),name);
    assert.deepEqual(JSON.parse(readFileSync(await file.path())),report);
  };

  // The highlighted vertices, consecutive edges and result fields must all belong to one receipt.
  await show('#saleor/chain/checkout/allocate/branch~short');
  assert.equal(await find('.fl-card').count(),checkout.nodes.length);
  assert.equal(await find('path[data-edge]').count(),checkout.edges.length);
  assert.deepEqual(new Set(checkout.scenarios.map(s=>s.proof)),new Set(receipts.map(r=>r.id)));
  for(const s of checkout.scenarios){
    await page.selectOption('#flow-scenario',s.id);
    const node=checkout.nodes.find(n=>n.id===s.focus),i=s.walk.indexOf(s.focus);
    const route='#saleor/chain/checkout/'+node.step+'/branch~'+node.id+'~'+s.id+'~'+i+(s.path==='payment'?'~payment':'');
    assert.equal(hash(),route);
    await checkFocus(node.id);
    assert.equal(await find('.fl-walk small').innerText(),'第 '+(i+1)+' 步，共 '+s.walk.length+' 步');
    const active=await find('.fl-card:not(.bypass)').evaluateAll(nodes=>nodes.map(n=>n.dataset.vertex));
    assert.deepEqual(new Set(active),new Set(s.walk),s.id);
    const edges=await find('path[data-edge][stroke-width="2.2"]').evaluateAll(nodes=>nodes.map(n=>n.dataset.edge));
    assert.deepEqual(new Set(edges),new Set(s.walk.slice(1).map((to,i)=>s.walk[i]+'-'+to)),s.id);
    const report=receipts.find(r=>r.id===s.proof),{response}=report;
    assert.equal(await find('.fl-evidence > p').first().innerText(),report.summary);
    const signals=await find('.fl-signal b').evaluateAll(nodes=>Object.fromEntries(nodes.map(n=>[n.textContent,n.nextElementSibling.textContent])));
    const error=response.errors[0];
    assert.deepEqual(signals,{
      order:response.order?report.entry?'返回原订单，标识和编号已核对':'已返回，数据库已核对':'null',
      ...(error?{'errors[0].code':error.code,'errors[0].field':String(error.field)}:{errors:'[]'}),
      confirmationNeeded:String(response.confirmationNeeded)
    },s.id);
    if(['payment-quota-race','payment-race'].includes(s.id)){
      await find('.fl-evidence summary').filter({hasText:'实测执行顺序'}).click();
      assert.equal(await find('.fl-trace li:visible').count(),report.trace.length,s.id);
      if(s.id==='payment-race')await download('flow-export-proof','saleor-checkout-branches.json',stock);
      else await download('flow-export-proof:exits','saleor-checkout-exits.json',exits);
      await act('dm-method:'+node.owner);
      assert.match(await find('.node-insight').innerText(),s.id==='payment-race'?/warehouse\.management\.allocate_stocks/:/warehouse\.management\.allocate_preorders/);
      await act('dm-tab:tx');
      await act('dm-group:create:evidence');
      assert.ok(hash().endsWith('~via~'+node.id+'~'+s.id+'~'+i),hash());
      await page.reload();
      await act('dm-tab:summary');
      assert.equal(hash(),route);
    }
    await act('flow-view:tx');
    if(s.family==='entry'){
      assert.equal(await find('[data-act^="dm-path:"]').count(),0);
      assert.ok(hash().includes('tx~entry~request'),hash());
    }
    if(s.focus==='concurrent')assert.ok(hash().includes('tx~payment~'+(s.id==='payment-missing-before'?'pay':'create')),hash());
    await act('flow-view:map');
    assert.equal(hash(),route);
    await checkFocus(node.id);
  }
  console.log('Checkout · '+receipts.length+' recorded responses, paths, transaction views and both exports verified.');

  // A link to a different decision must drop the old proof, including at a merge.
  await show('#saleor/chain/checkout/checkoutTotal/branch~checkoutTotal~payment-success~6~payment');
  await act('flow-edge:checkoutTotal-readyOrder');
  assert.equal(hash(),'#saleor/chain/checkout/allocate/branch~readyOrder');
  assert.equal(await find('.fl-evidence').count(),0);
  await act('flow-edge:checkoutTotal-readyOrder:back');
  await act('flow-edge:checkoutTotal-payPhase');
  await checkFocus('payPhase');
  assert.ok(hash().endsWith('~payment'),hash());
  await page.selectOption('#flow-locate','waitAction');
  const pending=hash();
  await act('flow-view:tx');
  await act('dm-group:create:0');
  await act('dm-group:pay:1');
  await act('flow-view:map');
  assert.equal(hash(),pending);
  await checkFocus('waitAction');

  // A repeated vertex on a loop has two distinct return addresses.
  const loop='#saleor/chain/prices/priceEvent/branch~nextBatch~two-batches~';
  await show(loop+'11');
  await act('flow-edge:nextBatch-priceBatch');
  const second='#saleor/chain/prices/priceBatch/branch~priceBatch~two-batches~12';
  assert.equal(hash(),second);
  await act('flow-view:tx');
  await page.reload();
  await act('flow-view:map');
  assert.equal(hash(),second);
  await act('flow-edge:nextBatch-priceBatch:back');
  assert.equal(hash(),loop+'11');
  await show(loop+'5');
  await act('flow-visit:6');
  assert.equal(hash(),second.replace('~12','~6'));
  assert.match(await find('.fl-walk').innerText(),/示意路径/);
  await act('flow-edge:priceBatch-empty');
  await checkFocus('empty');
  assert.equal(await find('.fl-walk').count(),0);
  console.log('Conditional navigation · proof reset and loop visits verified.');

  // Import a matching or stale source line as plain text, never apply it.
  const inspect=async (file,line,stale=false)=>{
    await show('#saleor/reviews',button('dialog:intake'));
    await act('dialog:intake');
    const original=stale?'unrelated source':sources[file].split('\n')[line-1];
    assert.ok(original);
    await find('#paste-patch').fill('diff --git a/'+file+' b/'+file+'\n@@ -'+line+' +'+line+' @@\n-'+original+'\n+    changed\n');
    await act('import-paste');
    await find('.incoming-row.picked').waitFor();
    assert.match(await find('.intake-legend').innerText(),/尚未验证/);
  };
  const warehouse='saleor/warehouse/',complete='saleor/checkout/complete_checkout.py';
  const anchors=[
    [warehouse+'availability.py',344,'earlyShort'],[warehouse+'management.py',198,'short'],
    [warehouse+'availability.py',538,'earlyQuota'],[warehouse+'management.py',906,'quotaShort'],
    [complete,1048,'precheckError'],[complete,1216,'stockError'],[complete,1958,'inactive']
  ];
  for(const [file,line,vertex] of anchors){
    await inspect(file,line);
    const step=checkout.nodes.find(n=>n.id===vertex).step;
    const action='chain:checkout:'+step+':branch~'+vertex;
    const card=find('.linked-evidence').filter({has:find(button(action))});
    const hidden=find('.impact-linked details:not([open])').filter({has:card});
    if(await hidden.count())await hidden.locator('summary').first().click();
    const signals=await card.locator('.d-note').allInnerTexts();
    assert.deepEqual(signals,checkout.edges.filter(e=>e.to===vertex).map(e=>e.when+' · '+e.signal),vertex);
    await act(action);
    await checkFocus(vertex);
    const route=hash();
    await page.goBack();
    await find('.incoming-row.picked').waitFor();
    if(await hidden.count())await hidden.locator('summary').first().click();
    await act('chain:checkout:'+step+':tests~via~'+vertex);
    await act('dm-tab:summary');
    assert.equal(hash(),route);
    if(vertex==='quotaShort'){
      assert.equal(await find('.fl-evidence').count(),0);
      await act('flow-run:payment-quota-race:quotaShort');
      assert.match(await find('.fl-evidence').innerText(),/INSUFFICIENT_STOCK/);
    }
  }
  await inspect(complete,1848);
  for(const v of ['precheckError','stockError'])assert.equal(await find('.linked-evidence [data-act$="branch~'+v+'"]').count(),1);
  await inspect(warehouse+'management.py',906,true);
  assert.equal(await find('.linked-evidence').count(),0);
  assert.match(await find('.incoming-row.picked').innerText(),/待定位/);
  console.log('Imported patches · seven branch anchors, a shared handler and stale source verified.');

  await show('#saleor/chain/fulfill/package');
  await act('dm-method:fulfill');
  assert.match(await find('.node-insight').innerText(),/warehouse\.management\.decrease_stock/);
  await act('dm-tab:summary');
  for(const node of businessFlows.fulfill.nodes.filter(n=>n.id!==n.step)){
    await act('flow-node:'+node.id);
    await checkFocus(node.id);
    assert.equal(await find('.node-insight h2').first().innerText(),node.label);
    const route=hash();
    await act('dm-tests:'+node.step);
    await act('dm-tab:summary');
    assert.equal(hash(),route);
  }

  await show('#saleor/standards/runs','.ordering-trials');
  const ordering=vendor('ordering'),history=vendor('quality-runs');
  assert.equal(await find('.run-history .run-tile').count(),history.history.length+1);
  const count=rows=>rows.filter(r=>r.status==='pass').length+' / '+rows.length;
  const table=await find('.ordering-trials tbody tr').evaluateAll(rows=>rows.map(row=>[...row.cells].map(td=>td.innerText)));
  assert.deepEqual(table,Object.entries(ordering.cases).filter(([id])=>!id.startsWith('added-')).map(([id,rows])=>[
    id.startsWith('tied-')?'相同':'相差 1 微秒',id.endsWith('-forward')?'升序':'降序',count(rows),count(ordering.cases['added-'+id])
  ]));
  await find('.ordering-trials summary').filter({hasText:'对照实验的失败位置'}).click();
  const trials=Object.values(ordering.cases).flat(),failed=trials.filter(r=>r.status==='fail');
  const problems=find('.ordering-trials .run-problem:visible');
  assert.equal(await problems.count(),failed.length);
  await problems.first().click();
  assert.equal(await find('.code-line.marked span').first().innerText(),String(failed[0].line));
  await page.keyboard.press('Escape');
  await download('dm-export-ordering','saleor-ordering.json',ordering);
  assert.deepEqual(errors,[]);
  console.log('Fulfillment and ordering · '+trials.length+' comparisons, failure source and export verified.');
} finally {
  await browser.close();
  server.close();
}
