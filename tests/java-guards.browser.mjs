// Optional, offline. Run "node tests/java-guards.browser.mjs [atlas.html | stock report directory]".
// An optional second path replaces the tiny Parcel.check snapshot with its analyzer JSON.
// Serve only the local report over loopback. The fixture's Java source is never executed.
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,statSync} from 'node:fs';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

let chromium;
try {
  ({chromium}=createRequire(import.meta.url)('playwright'));
} catch (e) {
  if (e.code!=='MODULE_NOT_FOUND'||!e.message.includes("'playwright'")) throw e;
  console.log('SKIP · Install Playwright locally for the optional Java sidebar check.');
  process.exit(0);
}
const root=fileURLToPath(new URL('../',import.meta.url));
const arg=resolve(process.argv[2]||join(root,'atlas.html'));
const file=statSync(arg).isDirectory()?join(arg,'index.html'):arg;
const html=readFileSync(file,'utf8');
const text=html.match(/<script id="payload" type="application\/json">([^<]+)<\/script>/)?.[1];
assert.ok(text,'Expected a standalone Stock report or gallery');
const payload=JSON.parse(text);
const gallery=payload.schema==='invaria-gallery/1';
const data=gallery?payload.projects.find(p=>p.id==='stock')?.data:payload;
assert.ok(data?.functions,'Missing stock project');
// Reduced from a two-way Java comparison. Inserting log(String,int) above log(int)
// reuses the first ID and line number. Only the finding's own side identifies its owner.
const id='Lamp.java::Lamp.log';
function overloadPage(reverse) {
  const first={id,file:'Lamp.java',symbol:'Lamp.log',line:12,end:18,lines:[],params:['level']};
  const inserted={...first,params:['label','reading']};
  const shifted={...first,id:id+'#2',symbol:'Lamp.log#2',line:19,end:26};
  const row=(before,after)=>({...(after||before),before,after,id:after?.id||'before:'+before.id,
    status:!after?'deleted':!before?'added':'modified'});
  const direct=reverse?[row(shifted,first),row(inserted,null)]:[row(null,inserted),row(first,shifted)];
  const finding=(side,value)=>({side,value,function:id,file:first.file,line:14,kind:'unhandled-outcome',confidence:'candidate'});
  const findings={introduced:[finding('after',reverse?'HIGH':'RED')],uncertain:[finding('before',reverse?'RED':'HIGH')]};
  const functions=direct.filter(d=>d.after).map(d=>({...d.after,calls:[],branches:[],returns:[]}));
  return html.replace(text,()=>JSON.stringify({functions,pr:{base:'a'.repeat(40),head:'b'.repeat(40),direct,findings}}));
}
const pages=new Map([['/',html],['/add',overloadPage(false)],['/remove',overloadPage(true)]]);
// Static projection of one Java try block and a terminal handler. No external project is needed.
const exception='catch (NumberFormatException problem)';
const parcel=process.argv[3]?JSON.parse(readFileSync(resolve(process.argv[3]),'utf8')):{functions:[{
  id:'Parcel.java::Parcel.check',symbol:'Parcel.check',file:'Parcel.java',language:'java',line:2,end:12,
  params:['code','strict'],calls:[{name:'Integer.parseInt',line:4}],branches:[],
  returns:[['raise',7,'problem','n5','('+exception+') && (strict)'],
    ['return',9,'REVIEW','n6','('+exception+') && (!(strict))'],['return',11,'VALID','n7','try 正常完成']]
    .map(([kind,line,value,node,condition])=>({kind,line,value,node,condition})),
  cfg:{entry:'n1',visualOnly:true,limitations:['候选异常边来自 Java 源码中的 try 和 catch 声明，汇总在 try 入口。未核实抛出位置、异常类型匹配或传播。此图不参与返回值遗漏判定。'],
    nodes:[['try',3,'try'],['step',4,'Integer.parseInt(code)'],['catch',5,exception],['if',6,'strict'],
      ['raise',7,'throw problem;'],['return',9,'return "REVIEW";'],['return',11,'return "VALID";']]
      .map(([kind,line,text],i)=>({id:'n'+(i+1),kind,line,end:line,text})),
    edges:[[2,7,'next'],[1,2,'body'],[4,5,'true','strict'],[4,6,'false','!(strict)'],[3,4,'next'],
      [1,3,'catch',exception,'candidate']]
      .map(([a,b,kind,condition,confidence])=>({from:'n'+a,to:'n'+b,kind,condition,confidence}))},
}]};
pages.set('/catch',html.replace(text,()=>JSON.stringify(parcel).replaceAll('<','\\u003c')));
const label=process.env.INVARIA_BROWSER_SHOTS||'java-guards';
assert.match(label,/^[A-Za-z0-9_-]+$/);
const output=join(root,'output','ts-cross',label);
mkdirSync(output,{recursive:true});
const executablePath=process.env.INVARIA_TEST_CHROMIUM||process.env.INVARIA_CHROMIUM||
  process.env.CHROMIUM||['/usr/bin/chromium','/usr/bin/google-chrome',chromium.executablePath()].find(existsSync);
assert.ok(executablePath,'Set INVARIA_TEST_CHROMIUM to the Chromium binary');
const browser=await chromium.launch({headless:true,executablePath});
const server=createServer((req,res)=>{
  const page=pages.get(new URL(req.url,'http://localhost').pathname);
  if (req.method!=='GET'||!page) return res.writeHead(404).end();
  res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store'}).end(page);
});
try {
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  const url=new URL('http://127.0.0.1:'+server.address().port);
  if (gallery) url.searchParams.set('project','stock');
  const page=await browser.newPage({serviceWorkers:'block'});
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console',m=>{if (m.type()==='error') errors.push(m.text());});
  await page.route('**/*',r=>{
    const dest=new URL(r.request().url());
    if (r.request().isNavigationRequest()&&dest.origin===url.origin&&pages.has(dest.pathname)) return r.continue();
    errors.push('Unexpected request '+dest.href.slice(0,90));return r.abort();
  });
  const card=page.locator('#context .guard-evidence');
  async function checkCatch(width) {
    const f=parcel.functions.find(f=>f.symbol==='Parcel.check');
    assert.equal(f.cfg.visualOnly,true);
    const at=line=>f.cfg.nodes.find(n=>n.line===line).id;
    await page.goto(url.origin+'/catch#flow?'+new URLSearchParams({f:f.id}));
    const branch=page.locator('.edgeLabel').filter({hasText:'候选'});
    await branch.waitFor();
    assert.match(await branch.innerText(),/候选.*异常/);
    assert.match(await branch.getAttribute('title'),/NumberFormatException/);
    const dashed=page.locator('.edgeGroup:has(.edge[stroke-dasharray])');
    assert.equal(await dashed.count(),1);
    assert.deepEqual(await dashed.evaluate(g=>[g.dataset.from,g.dataset.to,g.dataset.kind]),[at(3),at(5),'catch']);
    for (const [from,kind,to] of [[3,'body',4],[6,'true',7],[6,'false',9]]) {
      const edge=page.locator('.edgeGroup[data-from="'+at(from)+'"][data-kind="'+kind+'"]');
      assert.equal(await edge.getAttribute('data-to'),at(to));
    }
    const limit=page.locator('.layout .strip').filter({hasText:'try'});
    assert.ok(await limit.isVisible());
    assert.ok(await limit.evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight),'Limitation below fold');
    assert.match(await limit.innerText(),/候选.*try 入口.*未核实.*异常.*不参与.*遗漏判定/);
    assert.match(await page.locator('#context').innerText(),/try 正常完成/);
    assert.equal(await page.locator('.edge.gap').count(),0);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
    await page.screenshot({path:join(output,'catch-'+width+'.png')});
    await branch.click();
    await page.locator('.step.chosen[data-node="'+at(5)+'"]').waitFor();
    assert.ok((await page.locator('#context').innerText()).includes('NumberFormatException'));
    for (const [line,expected,condition] of [[7,[3,5,6,7],/throw problem/],[9,[3,5,6,9],/REVIEW/],[11,[3,4,11],/VALID/]]) {
      const selector='[data-node="'+at(line)+'"]';
      await page.locator('.step'+selector).click();
      await page.locator('.step.chosen'+selector).waitFor();
      assert.deepEqual(await page.locator('#context .route a').allTextContents(),expected.map(n=>'L'+n));
      assert.equal(await dashed.locator('.edge.trace').count(),line===11?0:1);
      assert.match(await page.locator('#context .bigcode').first().innerText(),condition);
    }
  }
  async function open(symbol) {
    const found=data.functions.filter(f=>f.symbol===symbol);
    assert.equal(found.length,1,symbol);
    const f=found[0];
    await page.goto(url.href+'#flow?'+new URLSearchParams({f:f.id}));
    await page.locator('#app:not([aria-busy]) #context .bigcode').filter({hasText:f.symbol+'('}).first().waitFor();
    const edges=await page.locator('.edgeGroup').evaluateAll(els=>els.map(x=>[x.dataset.from,x.dataset.to]));
    assert.deepEqual(edges,(f.cfg?.edges||[]).map(e=>[e.from,e.to]));
    assert.equal(await page.locator('.edge.gap,.guard-evidence a').count(),0);
    return f;
  }
  for (const [width,height] of [[1440,900],[390,844]]) {
    await page.setViewportSize({width,height});
    for (const [symbol,line,end] of [['Stock.reserve',16,22],['Stock.available',24,26]]) {
      const f=await open(symbol);
      assert.equal(f.file,'Stock.java');
      assert.deepEqual((f.guards||[]).map(g=>[g.kind,g.monitor,g.scope,g.sourceLine,g.line,g.end]),
        [['synchronized','this','method',line,line,end]],symbol);
      assert.equal(await card.count(),1);
      assert.equal(await card.locator('.pill').innerText(),'实例监视器');
      assert.equal(await card.locator('code').first().innerText(),'this');
      const visible=await card.innerText();
      assert.ok(visible.includes('方法体 L'+line+'–'+end));
      assert.match(visible,/同一实例.*共用/);
      assert.ok(!visible.includes('事务'));
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
      await card.scrollIntoViewIfNeeded();
      if (symbol==='Stock.reserve') await page.screenshot({path:join(output,'reserve-'+width+'.png')});
      await card.locator('button.ref').click();
      const source=page.locator('dialog[open] .srcrow.mark');
      await source.waitFor();
      assert.equal(await source.locator('em').innerText(),String(line));
      assert.ok((await source.innerText()).includes('synchronized '));
      assert.ok((await source.innerText()).includes(symbol.split('.')[1]+'('));
      await page.keyboard.press('Escape');
    }
    for (const symbol of ['Checkout.submit','Stock.sku']) {
      await open(symbol);
      assert.equal(await card.count(),0,'Protection leaked to '+symbol);
    }
    await checkCatch(width);
  }
  for (const [path,key,value] of [['/add',id,'RED'],['/add',id+'#2','HIGH'],
      ['/remove',id,'HIGH'],['/remove','before:'+id,'RED']]) {
    const hash='#pr?'+new URLSearchParams({d:key});
    await page.goto(url.origin+path+hash);
    await page.locator('.review-list .selected[href="'+hash+'"]').waitFor();
    assert.deepEqual(await page.locator('.review-main > div.section .note code').allTextContents(),[value],path+' '+key);
    assert.deepEqual((await page.locator('.review-list .section .note code').allTextContents()).sort(),['HIGH','RED']);
  }
  assert.deepEqual(errors,[]);
  console.log('PASS · both instance monitors, 2 unguarded controls, 3 try/catch paths, 1440/390 px, 4 overload cards, no extra edges or external requests');
} finally {
  await browser.close();
  server.close();
}
