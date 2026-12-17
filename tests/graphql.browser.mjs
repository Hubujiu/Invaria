// Optional offline UI checks. Run "node tests/graphql.browser.mjs atlas.html"
// or pass an analyzer output directory (plain or segmented) containing GraphQL fields.
import assert from 'node:assert/strict';
import {createReadStream,existsSync,mkdirSync,readFileSync,statSync} from 'node:fs';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gunzipSync} from 'node:zlib';

const root=fileURLToPath(new URL('../',import.meta.url));
const arg=resolve(process.argv[2]||join(root,'atlas.html'));
const path=statSync(arg).isDirectory()?join(arg,'index.html'):arg;
const label=process.env.INVARIA_BROWSER_SHOTS||'graphql';
assert.match(label,/^[A-Za-z0-9_-]+$/);
const output=join(root,'output','archify',label);
mkdirSync(output,{recursive:true});
function readIndex() {
  const raw=readFileSync(path,'utf8').match(/<script id="payload" type="application\/json">([^<]+)<\/script>/)?.[1];
  assert.ok(raw,'Expected an offline atlas');
  if (raw.trimStart().startsWith('{')) return JSON.parse(raw);
  const plan=JSON.parse(gunzipSync(Buffer.from(raw,'base64')));
  assert.equal(plan.schema,'invaria-segments/1');
  return plan.root;
}
const index=readIndex();
const gallery=index.schema==='invaria-gallery/1';
const samples=(gallery?index.projects:[{id:'single',data:index}]).filter(p=>p.data.graphqlFields?.length);
assert.ok(samples.length,'No GraphQL sample in the selected report');
let chromium;
try {
  ({chromium}=createRequire(import.meta.url)('playwright'));
} catch (e) {
  if (e.code!=='MODULE_NOT_FOUND'||!e.message.includes("'playwright'")) throw e;
  console.log('SKIP · Install Playwright locally to run optional browser checks.');
  process.exit(0);
}
const executablePath=process.env.INVARIA_TEST_CHROMIUM||process.env.INVARIA_CHROMIUM||
  process.env.CHROMIUM||['/usr/bin/chromium','/usr/bin/google-chrome',chromium.executablePath()].find(existsSync);
assert.ok(executablePath,'Set INVARIA_TEST_CHROMIUM to an existing Chromium executable');
const server=createServer((req,res)=>{
  if (req.method!=='GET'||new URL(req.url,'http://localhost').pathname!=='/') return res.writeHead(404).end();
  res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store'});
  createReadStream(path).pipe(res);
});
const browser=await chromium.launch({headless:true,executablePath});
try {
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  const base='http://127.0.0.1:'+server.address().port;
  const desktop={width:1440,height:900};
  const p=await browser.newPage({viewport:desktop,serviceWorkers:'block'});
  p.setDefaultTimeout(18000);
  const errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  p.on('console',m=>{if (m.type()==='error') errors.push(m.text());});
  await p.route('**/*',r=>{
    const dest=new URL(r.request().url());
    if (r.request().isNavigationRequest()&&dest.origin===base&&dest.pathname==='/') return r.continue();
    errors.push('Unexpected request '+dest.href.slice(0,90));return r.abort();
  });
  const wait=sel=>p.locator('#app:not([aria-busy]) '+sel).first().waitFor();
  const stable=()=>p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  const loc=site=>site.file+':'+site.line;
  const params=href=>Object.fromEntries(new URLSearchParams(href.split('?')[1]));
  const groupKey=f=>f.group?JSON.stringify([f.file,f.group]):f.file;
  const visibleIds=()=>p.locator('.field-name').evaluateAll(els=>els.map(e=>e.dataset.operation));
  async function source(button,site) {
    await button.click();
    await p.locator('dialog[open] .srcrow.mark').first().waitFor();
    assert.ok((await p.locator('#dialog-title').innerText()).startsWith(loc(site)),loc(site));
    assert.equal(await p.locator('dialog .srcrow.mark em').first().textContent(),String(site.line));
    await p.keyboard.press('Escape');
  }
  for (const [sample,{id,data}] of samples.entries()) {
    const fields=data.graphqlFields,byId=new Map(data.functions.map(f=>[f.id,f]));
    assert.equal(new Set(fields.map(op=>op.id)).size,fields.length);
    const targets=op=>!op.outside&&['resolver','mutate','hook'].includes(op.role)?byId.get(op.target):null;
    const defaultFields=!data.scope?.focusPr&&!['selected','focus-pr'].includes(data.entrySummary?.mode)&&
      !data.entries?.some(e=>e.basis==='selected')&&fields.length>(data.entrySummary?.declarations||0);
    const groups=new Map();
    for (const op of fields) {
      if (!groups.has(groupKey(op))) groups.set(groupKey(op),[]);
      groups.get(groupKey(op)).push(op);
    }
    const url=new URL(base);
    if (gallery) url.searchParams.set('project',id);
    const shot=async name=>{
      await stable();
      assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),p.viewportSize().width,name+' overflow');
      await p.screenshot({path:join(output,'fields-'+(gallery?sample+'-':'')+name+'.png')});
    };
    const directory=async()=>{
      await p.goto(url.href+'#operations');await wait('.domain');await stable();
    };
    const search=async term=>{
      await p.locator('#query').fill(term);
      await wait('.field-name');await stable();
      assert.equal(params(p.url().split('#')[1]).s,term);
    };
    await p.goto(url.href);await wait('h1');
    assert.equal(await p.locator('.op-grid').count(),Number(defaultFields),'default view changed user intent');
    if (!defaultFields) await directory();
    await shot('index');
    const domains=p.locator('.domain');
    assert.equal(await domains.count(),groups.size);
    const inView=await domains.evaluateAll(els=>els.filter(el=>el.getBoundingClientRect().bottom<=innerHeight).length);
    assert.equal(await p.locator('.wire,.edgeGroup').count(),0,'declarations cannot establish calls');
    assert.equal(await p.locator('.field-link path').count(),1);
    assert.equal(await p.locator('.domain.active').count(),1);
    const found=[];
    for (let i=0;i<groups.size;i++) {
      const domain=domains.nth(i), href=await domain.getAttribute('href'), key=params(href).group;
      const expected=groups.get(key);
      assert.ok(expected?.length,key);
      if (i) {
        await domain.click();
        await p.waitForFunction(href=>document.querySelector('.domain.active')?.hash===href,href);
      }
      const items=await p.locator('.field-name').evaluateAll(els=>els.map(a=>({
        id:a.dataset.operation,name:a.querySelector('code').textContent,href:a.hash,
        line:a.parentElement.querySelector('button')?.dataset.line
      })));
      assert.deepEqual(items.map(r=>r.id).sort(),expected.map(r=>r.id).sort());
      for (const item of items) {
        const op=expected.find(e=>e.id===item.id), fn=targets(op);
        assert.equal(item.name,op.name);
        if (item.line) assert.equal(Number(item.line),op.line);
        assert.deepEqual(params(item.href),fn?{f:fn.id,operation:op.id}:{id:op.id});
        assert.ok(item.href.startsWith(fn?'#flow?':'#operation?'));
        found.push(op.id);
      }
    }
    assert.equal(new Set(found).size,fields.length);
    const repeats=fields.find(f=>fields.some(t=>t!==f&&t.kind===f.kind&&t.name===f.name));
    if (repeats) {
      await search(repeats.kind+'.'+repeats.name);
      const identical=fields.filter(t=>t.kind===repeats.kind&&t.name===repeats.name);
      assert.deepEqual((await visibleIds()).sort(),identical.map(f=>f.id).sort());
      const text=await p.locator('.field-panel').textContent();
      for (const op of identical) assert.ok(text.includes(loc(op.schema)));
      await shot('assemblies');
    }
    const picks=new Set(['orders','checkoutComplete','accountRegister'].map(n=>fields.find(f=>f.name===n)));
    for (const role of new Set(fields.map(f=>f.role))) {
      if (![...picks].some(f=>f?.role===role)) picks.add(fields.find(f=>f.role===role));
    }
    picks.add(fields.find(f=>f.outside));
    picks.add(fields.find(f=>f.wrapped));
    if (repeats) fields.filter(f=>f.kind===repeats.kind&&f.name===repeats.name).slice(0,2).forEach(f=>picks.add(f));
    picks.delete(undefined);
    for (const op of picks) {
      const fn=targets(op);
      await directory(); await search(op.name);
      const ids=await visibleIds();
      assert.deepEqual(ids.slice().sort(),fields.filter(r=>r.name.toLowerCase()===op.name.toLowerCase()).map(r=>r.id).sort());
      if (op.wrapped) assert.match(await p.locator('.hero').innerText(),/包装后的实际调用待核对/);
      await p.locator('.field-name').nth(ids.indexOf(op.id)).click();
      await wait('.field-evidence');
      const evidence=await p.locator('.field-evidence').textContent();
      assert.ok(evidence.includes(loc(op))&&evidence.includes(loc(op.schema)));
      for (const site of op.evidence) assert.ok(evidence.includes(loc(site)),loc(site));
      if (op.wrapped) assert.ok(evidence.includes('包装后的实际调用待核对'));
      if (fn) {
        assert.equal(params(p.url().split('#')[1]).f,fn.id);
        assert.ok((await p.locator('#context .bigcode').first().textContent()).startsWith(fn.symbol+'('));
        if (op.role==='hook') assert.ok(evidence.includes('业务钩子'));
      } else {
        assert.equal(await p.locator('.graph,.wire,.edgeGroup,.step').count(),0);
        if (op.outside) assert.match(evidence,/视图外/);
      }
      const declaration=p.locator('.field-evidence > .row button.ref').first();
      if (await declaration.count()) await source(declaration,op);
      const definition=p.locator('#context button.ref').first();
      if (fn&&await definition.count()) await source(definition,fn);
      await shot(op.outside?'outside':op.role);
      await p.reload();await wait('.field-evidence');
      assert.ok((await p.locator('.field-evidence').textContent()).includes(loc(op)));
      if (fn&&await p.locator('.step').count()) {
        await p.locator('.step').first().click(); await wait('.step.chosen');
        assert.equal(params(p.url().split('#')[1]).operation,op.id);
      }
    }
    await p.setViewportSize({width:390,height:844});await directory();
    const probe=[...picks][0];
    await search(probe.name);await shot('390-search');
    const first=p.locator('.field-name').first();
    assert.ok((await first.boundingBox()).y<844,'narrow field search below fold');
    await p.keyboard.press('Enter');await wait('.field-evidence');await shot('390-detail');
    await directory();
    const roles={resolver:'解析器',mutate:'变更方法',hook:'业务钩子',candidate:'待核对',unresolved:'仅声明'};
    const role=probe.outside?'目标在视图外':roles[probe.role];
    await search(role);assert.ok((await visibleIds()).includes(probe.id));
    await p.locator('.field-panel .toolbar .text-link').click();await wait('.toolbar');
    assert.ok(new URL(p.url()).hash.startsWith('#map?s='));
    await p.setViewportSize(desktop);await p.goto(url.href+'#map');await wait('.toolbar');
    assert.equal(await p.locator('.op-grid').count(),0);
    if (data.pr?.base) {
      await p.goto(url.href+'#pr');await wait('.review-grid');
      assert.equal(await p.locator('.op-grid').count(),0);
    }
    console.log(id+' · '+found.length+' field links, '+inView+'/'+groups.size+' groups above fold, '+picks.size+' detail checks');
  }
  assert.deepEqual(errors,[]);
  console.log('PASS · no page errors or external requests');
} finally {
  await browser.close();
  server.close();
}
