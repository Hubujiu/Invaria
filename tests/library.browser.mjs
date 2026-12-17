// Optional Playwright smoke test. The project-map suite also supplies a references-only map and a loop.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

export async function checkLibrary(file,overview,loop){
  const {chromium}=createRequire(import.meta.url)('playwright');
  const executablePath=process.env.INVARIA_TEST_CHROMIUM||
    (existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
  const browser=await chromium.launch({headless:true,executablePath});
  try{
    const page=await browser.newPage({viewport:{width:1440,height:900},offline:true});
    page.setDefaultTimeout(5000);
    const errors=[],external=[],pages=new Map();
    // Fulfil only the supplied documents in memory. Even managed browsers that block file URLs
    // can exercise the offline HTML without opening a port or allowing subresource requests.
    await page.route('**/*',route=>{
      const path=pages.get(route.request().url());
      return path?route.fulfill({path,contentType:'text/html; charset=utf-8'}):route.abort();
    });
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{if(!pages.has(r.url()))external.push(r.url())});
    const find=s=>page.locator(s);
    const click=s=>find(s).click();
    const arrived=async hash=>{
      await page.waitForFunction(h=>location.hash==='#'+h,hash);
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      assert.deepEqual(errors,[]);
    };
    const goto=async hash=>{
      await page.evaluate(h=>{location.hash=h},hash);
      await arrived(hash);
    };
    const open=async path=>{
      const url='http://127.0.0.1/library-'+pages.size+'.html';
      pages.set(url,path);
      await page.goto(url);
      await arrived('links');
      await find('.links .wire').first().waitFor({state:'attached'});
    };
    await open(file);
    const data=JSON.parse(await find('#payload').textContent());
    assert.equal(await find('.links .wire').count(),13);
    await click('#about');
    assert.match(await find('dialog[open]').innerText(),/图纸说明/);
    await click('dialog .close');
    await click('[data-f="borrow"] .feature-name');
    await arrived('flow/borrow');
    assert.equal(await find('.outcome').count(),8);
    assert.equal(await find('.block').count(),12);
    assert.equal(await find('.guard').count(),12);
    await find('#walk').selectOption('rollback');
    await arrived('flow/borrow/failed/rollback/5');
    await page.getByText('上一步',{exact:true}).click();
    await arrived('flow/borrow/issue/rollback/4');
    await click('[data-edge="issue-loaned"]');
    await arrived('flow/borrow/loaned');
    assert.equal(await find('.states').count(),0,'leaving a recorded path must not transfer the receipt');
    await click('.title-actions .btn');
    await arrived('links/borrow');
    await click('a[href="#matrix/borrow"]');
    await arrived('matrix/borrow');
    await click('.cell[href="#matrix/borrow/shelf"]');
    await arrived('matrix/borrow/shelf');
    await find('aside .origin').first().click();
    assert.match(await find('dialog[open] .line.hit').innerText(),/SELECT 1 FROM books/);
    await click('dialog .close');
    await goto('flow/giveBack/passOn');
    await click('aside .primary');
    await arrived('flow/handoff');
    await goto('flow/handoff/first');
    await page.getByText('返回还书',{exact:true}).click();
    await arrived('flow/giveBack/passOn');
    await goto('changes/borrow');
    assert.ok(await find('.delta.added').count());
    assert.ok(await find('.delta.removed').count());
    await click('.brand');
    await arrived('links');

    for(const row of data.receipts.runs){
      const g=data.graphs[row.feature],i=row.trace.length-1,last=row.trace[i];
      await goto(['flow',row.feature,last.node,row.scenario,i].join('/'));
      assert.equal(await find('#walk').inputValue(),row.scenario);
      assert.equal(await find('.block').count(),g.nodes.length);
      assert.equal(await find('.guard').count(),g.edges.length);
      assert.equal(await find('.block.hit').getAttribute('data-node'),last.node);
      assert.equal(await find('aside .reply').first().textContent(),row.response);
      const actual=await find('.states tbody tr').evaluateAll(rows=>rows.map(r=>[...r.cells].map(c=>c.textContent)));
      assert.deepEqual(actual,row.changes.map(c=>[c.field,c.before,c.after]));
      const details=find('aside details').filter({hasText:'复现条件与执行位置'});
      await details.locator('summary').click();
      const anchors=details.locator('button.ref');
      assert.equal(await anchors.count(),row.trace.length);
      await anchors.last().click();
      const excerpt=data.excerpts[last.file][last.line];
      assert.equal(await find('dialog[open] .line.hit').textContent(),last.line+excerpt.lines[last.line-excerpt.start]);
      await click('dialog .close');
    }

    if(overview){
      await open(overview);
      assert.equal(await find('a[href^="#flow/"]').count(),0);
      assert.equal(await find('aside .primary').count(),0);
      await goto('links/giveBack/desk');
      assert.equal(await find('aside button.ref').count(),2);
      await find('aside button.ref').last().click();
      assert.match(await find('dialog[open] .line.hit').innerText(),/waitlist.promote/);
      await click('dialog .close');
      await click('.relation a[href="#links/handoff"]');
      await arrived('links/handoff');
      await goto('matrix/giveBack/desk');
      assert.equal(await find('aside button.ref').count(),2);
      await goto('changes/giveBack');
      assert.equal(await find('a[href^="#flow/"]').count(),0);
    }
    if(loop){
      await open(loop);
      await click('[data-f="poll"] .feature-name');
      await arrived('flow/poll');
      assert.equal(await find('[data-route]').count(),4);
      assert.equal(await find('.outcome').count(),2,'keep the outcome without a recorded walk');
      assert.equal(await find('.edge-index .side-item').count(),4);
      const loopPath=await find('[data-route="again"]').evaluate(el=>el.getBBox().height);
      assert.ok(loopPath>52,'a self-loop must leave and re-enter the node');
      await find('#walk').selectOption('twice');
      await arrived('flow/poll/poll/twice/2');
      await page.getByText('上一步',{exact:true}).click();
      await arrived('flow/poll/poll/twice/1');
      await click('.guard.loop');
      await arrived('flow/poll/poll/twice/2');
      await click('.guard.loop');
      await arrived('flow/poll/poll');
      assert.equal(await find('#walk').inputValue(),'');
      await goto('flow/poll');
      await click('.outcome[href="#flow/poll/cancel"]');
      await arrived('flow/poll/cancel');
    }
    assert.deepEqual(errors,[]);
    assert.deepEqual(external,[]);
    console.log('Offline library verified with '+data.receipts.runs.length+' receipts'+
      (loop?' plus the references-only overview and loop fixture.':'.'));
  }finally{await browser.close()}
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  await checkLibrary(fileURLToPath(new URL('../examples/pocket-library/index.html',import.meta.url)));
}
