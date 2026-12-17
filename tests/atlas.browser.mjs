// Optional acceptance suite. Run "node tests/atlas.browser.mjs [atlas.html]".
// Uses an installed Playwright and local Chromium with isolated loopback. No downloads.
// Set INVARIA_TEST_FILE_URL=1 to also navigate file: URLs where local policy permits.
import assert from 'node:assert/strict';
import {closeSync,existsSync,mkdirSync,openSync,readFileSync,readSync,statSync} from 'node:fs';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const require=createRequire(import.meta.url);
let chromium;
try {
  ({chromium}=require('playwright'));
} catch (e) {
  if (e.code!=='MODULE_NOT_FOUND'||!e.message.includes("'playwright'")) throw e;
  console.log('SKIP · Playwright is optional. Install it locally to run the browser suite.');
  process.exit(0);
}

const root=fileURLToPath(new URL('../',import.meta.url));
const input=resolve(process.argv[2]||join(root,'atlas.html'));
const gallery=statSync(input).isDirectory()?join(input,'index.html'):input;
// Large single-file reports have one gzip block per script. Avoid duplicating one
// of these reports in memory to create the small synthetic samples below.
function segmented(file) {
  const fd=openSync(file,'r');
  try {
    const start=Buffer.alloc(256*1024);
    const length=readSync(fd,start,0,start.length,0);
    return /<script id="(?:payload|c\d+|searchTerms)" type="application\/json">H4sI/.test(start.toString('utf8',0,length));
  } finally { closeSync(fd); }
}
if (segmented(gallery)) {
  await import('./atlas-large.browser.mjs');
  process.exit(process.exitCode??0);
}
const run=process.env.INVARIA_BROWSER_SHOTS||'';
assert.match(run,/^[A-Za-z0-9_-]*$/,'Use a plain test run name for INVARIA_BROWSER_SHOTS');
const output=join(root,'output','archify',run);
mkdirSync(output,{recursive:true});
const html=readFileSync(gallery,'utf8');
const marker=/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/;
const match=html.match(marker);
assert.ok(match,'Expected a standalone atlas or offline gallery');
const payload=JSON.parse(match[1]);
const multi=payload.schema==='invaria-gallery/1';
const projects=multi?payload.projects:[{id:'single',data:payload}];
assert.ok(projects.length,'Empty gallery');
const pages=new Map([['/',html]]);
const ticket=projects.find(p=>p.id==='ticket');
const sample=ticket||projects[0];
const embed=data=>html.replace(marker,()=>'<script id="payload" type="application/json">'+
  JSON.stringify(data).replaceAll('<','\\u003c')+'</script>');
pages.set('/single',embed(sample.data));
// Treat even a full script closing tag as user-visible text.
const literal='</script><img src=x onerror="window.unsafe=true">';
pages.set('/literal',embed({...sample.data,title:literal}));
// A self-contained fixture with the MDN library's distribution of declarations,
// three different GET / registration sites and a separate unbound candidate.
function libraryRoutes(extra=0) {
  const entries=[],functions=[],excerpts={};
  const owners=['author','book','bookinstance','genre','index','users'];
  const operations=['create',':id/delete',':id/delete',':id','list',':id/update','root'];
  const prefixes=[6,7,6,6,1,1];
  for (const [i,owner] of owners.entries()) {
    const file=i<4?'controllers/'+owner+'Controller.js':'routes/'+owner+'.js';
    const router=i<4?'routes/catalog.js':file;
    for (let j=0;j<prefixes[i];j++) {
      const path=i>=4||j===6?'/':j===4?'/'+owner+'s':'/'+owner+'/'+operations[j];
      const symbol=owner+j, id=file+'::'+symbol;
      const declaration=(path,line)=>({kind:'http',confidence:'declaration',framework:'express',
        file:router,line,method:j===2?'POST':'GET',path});
      const declarations=[declaration(path,10+entries.length)];
      if (i===0&&j===0) for (let k=0;k<extra;k++) {
        declarations.push(declaration('/alias/'+('long-'.repeat(42))+k,100+k));
      }
      for (const d of declarations) (excerpts[router]??={})[d.line]=d.method+' '+d.path;
      functions.push({file,symbol,id,params:[],line:1,end:1,branches:[],calls:[],returns:[],declarations});
      entries.push({id,primary:true,modules:[file],declarations});
    }
  }
  const id='app.js::unbound';
  entries.push({id,primary:false,modules:['app.js']});
  functions.push({id,file:'app.js',symbol:'unbound',params:[],line:1,end:1,branches:[],calls:[],returns:[]});
  return {title:'图书馆接口测试',entrySummary:{mode:'declared',declarations:27+extra},functions,entries,excerpts};
}
const library=libraryRoutes();
pages.set('/library',embed(library));
pages.set('/many',embed(libraryRoutes(11)));
// Missing proof must fall back to the original CFG, never to a partially connected diagram.
const invalid=structuredClone(sample.data);
const damaged=invalid.functions.find(f=>f.view?.edges.length);
if (damaged) {
  damaged.view.edges[0].evidence=[-1];
  pages.set('/invalid',embed(invalid));
}
// Exercise a narrow review window without dropping caller IDs or fabricating module links.
if (ticket) {
  const scoped=structuredClone(ticket.data);
  const total=scoped.functions.length;
  const caller=scoped.functions.find(f=>f.id==='counter.py::purchase');
  scoped.functions=[caller];
  scoped.entries=scoped.entries.filter(e=>e.id===caller.id);
  scoped.entries[0].modules=[caller.module];
  scoped.modules=scoped.modules.filter(m=>m.id===caller.module);
  const findings=scoped.findings.length;
  scoped.findings=scoped.findings.filter(a=>a.function===caller.id);
  caller.calls[0].outside=true;
  scoped.scope={focusPr:{functions:total,keptFunctions:1,findings,keptFindings:scoped.findings.length,
    outsideCalls:1,outsideCandidates:0}};
  Object.assign(scoped.pr.summary,{scopeLimited:true,totalFiles:12,totalAddedLines:63,
    totalDeletedLines:5,unsupportedFiles:2,binaryFiles:1});
  pages.set('/scoped',embed(scoped));
}

const browserPath=process.env.INVARIA_TEST_CHROMIUM||process.env.INVARIA_CHROMIUM||process.env.CHROMIUM||
  ['/usr/bin/chromium','/usr/bin/google-chrome',chromium.executablePath()].find(p=>p&&existsSync(p));
if (!browserPath) throw Error('Set INVARIA_CHROMIUM to an existing Chromium executable.');
const browser=await chromium.launch({headless:true,executablePath:browserPath});
const server=createServer((req,res)=>{
  const path=new URL(req.url,'http://localhost').pathname;
  if (req.method!=='GET'||!pages.has(path)) { res.writeHead(404); return res.end(); }
  res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
  res.end(pages.get(path));
});
try {
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  const base='http://127.0.0.1:'+server.address().port;
  const file=pathToFileURL(gallery);
  const standalone=process.env.INVARIA_TEST_FILE_URL==='1'?file.href:base+'/';
  const desktop={width:1440,height:900};
  const p=await browser.newPage({viewport:desktop,deviceScaleFactor:1});
  p.setDefaultTimeout(7000);
  const errors=[];
  p.on('pageerror',e=>errors.push(e.stack));
  p.on('console',m=>{if(m.type()==='error') errors.push(m.text());});
  await p.route('**/*',route=>{
    const url=new URL(route.request().url());
    const local=url.origin===base&&pages.has(url.pathname);
    const offline=url.protocol==='file:'&&url.pathname===file.pathname;
    if (local||offline) return route.continue();
    errors.push('Unexpected request '+url.href);
    return route.abort();
  });
  const wait=selector=>p.locator(selector).first().waitFor({state:'visible'});
  const settled=()=>p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const snap=async name=>{
    await settled();
    const width=await p.evaluate(()=>document.documentElement.scrollWidth);
    assert.equal(width,p.viewportSize().width,name+' page overflow');
    await p.screenshot({path:join(output,name+'.png')});
  };
  const show=async (id,hash='map',address=base+'/')=>{
    const url=new URL(address);
    if (multi&&id) url.searchParams.set('project',id);
    url.hash=hash;
    await p.goto(url.href);
    await wait('main h1');
    await settled();
    if (multi) assert.equal(await p.locator('#project').inputValue(),id||projects[0].id);
  };
  const flow=(f,node,mode)=>'flow?'+new URLSearchParams({f:f.id,...(node?{n:node}:{}),...(mode?{mode}:{})});
  const visit=async hash=>{
    await p.evaluate(hash=>{location.hash=hash;},hash);
    await settled();
  };
  const readGraph=()=>p.evaluate(()=>{
    const els=[...document.querySelectorAll('[data-node]')];
    const boxes=els.map(n=>n.getBoundingClientRect());
    const edges=[...document.querySelectorAll('[data-edge]')];
    return {
      mode:document.querySelector('.graph')?.dataset.mode,
      ids:els.map(n=>n.dataset.node),
      edges:edges.map(e=>e.dataset.evidence.split(',').map(Number)),
      endpoints:edges.map(e=>[e.dataset.from,e.dataset.to,e.dataset.kind]),
      overlap:boxes.some((a,i)=>boxes.slice(i+1).some(b=>a.left<b.right&&a.right>b.left&&a.top<b.bottom&&a.bottom>b.top)),
      attachedGaps:document.querySelectorAll('.gap[data-edge],.gap[data-node]').length,
      gaps:document.querySelectorAll('.edge.gap').length
    };
  });
  let graphs=0, mapped=0, edges=0;
  const checkGraph=async (f,source=false)=>{
    const compact=f.view&&!source;
    const expected=compact?f.view:f.cfg;
    const g=await readGraph();
    assert.equal(g.mode,compact?'compact':'source',f.id+' mode');
    assert.deepEqual(g.ids,expected.nodes.map(n=>n.id),f.id+' nodes');
    assert.deepEqual(g.endpoints,expected.edges.map(e=>[e.from,e.to,e.kind]),f.id+' edge endpoints');
    assert.deepEqual(g.edges,expected.edges.map((e,i)=>compact?e.evidence:[i]),f.id+' edge evidence');
    assert.deepEqual([...new Set(g.edges.flat())].sort((a,b)=>a-b),f.cfg.edges.map((e,i)=>i),f.id+' coverage');
    assert.equal(g.attachedGaps,0,'A dangling warning must stay outside the graph');
    assert.equal(g.overlap,false,f.id+' step overlap');
    graphs++; edges+=g.edges.length;
  };
  const readIds=()=>p.locator('.feature .read').evaluateAll(els=>
    els.map(e=>new URLSearchParams(e.hash.split('?')[1]).get('f')));
  const checkGroups=async (data,strict=false)=>{
    const owners=new Map();
    const narrow=p.viewportSize().width<=735;
    for (const e of data.entries.filter(e=>e.primary)) {
      const fn=data.functions.find(f=>f.id===e.id);
      const m=fn.module||fn.file;
      if (!owners.has(m)) owners.set(m,[]);
      for (const d of e.declarations) owners.get(m).push([e.id,d.method,d.path||'空路径',d.file,d.line]);
    }
    const groups=await p.locator('.reg-group').evaluateAll(els=>els.map(el=>{
      const list=[...el.querySelectorAll('.operation')];
      const panel=el.querySelector('.module .read');
      const screen=n=>n.offsetWidth>0&&n.getBoundingClientRect().bottom<=innerHeight;
      return {
        owner:el.dataset.owner,module:new URLSearchParams(panel.hash.split('?')[1]).get('m'),
        rows:list.map(n=>{
          const a=n.querySelector('.read'), loc=n.querySelector('.registration');
          const handler=new URLSearchParams(a.hash.split('?')[1]).get('f');
          return [handler,n.querySelector('.pill').textContent,n.querySelector('.endpoint code').textContent,
            loc.dataset.file||loc.title.split(':').slice(0,-1).join(':'),Number(loc.textContent.slice(1))];
        }),
        visible:list.filter(n=>n.offsetWidth>0).length,onScreen:screen(panel)&&list.filter(n=>n.offsetWidth>0).every(screen)
      };
    }));
    assert.deepEqual(groups.map(g=>g.owner),[...owners.keys()],'definition modules in first-seen order');
    for (const g of groups) {
      assert.equal(g.module,g.owner);
      assert.deepEqual(g.rows,owners.get(g.owner),'registrations preserve order, duplicates and source sites');
      assert.equal(g.visible,Math.min(narrow?1:8,g.rows.length));
      if (strict) assert.ok(g.onScreen,g.owner+' should be visible on first screen');
    }
    assert.equal(await p.locator('.wire').count(),0,'A group indicates definition, never an inferred call');
  };
  for (const viewport of [desktop,{width:390,height:844}]) {
    await p.setViewportSize(viewport);
    await p.goto(base+'/library'); await wait('.reg-group');
    await checkGroups(library,true);
    assert.equal(await p.locator('.operation').count(),27);
    const ops=p.locator('.operation .read');
    const roots=await ops.evaluateAll(els=>els.filter(n=>n.querySelector('code').textContent==='/').length);
    assert.equal(roots,3);
    await p.goto(base+'/many'); await wait('.reg-group');
    await checkGroups(libraryRoutes(11));
    const first=p.locator('.reg-group').first();
    await first.locator('summary').press('Enter');
    assert.equal(await first.locator('.operation:visible').count(),17);
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),viewport.width);
    const row=first.locator('.operation').nth(11);
    await row.locator('.registration').click(); await wait('dialog[open]');
    assert.equal(await p.locator('#dialog-title').innerText(),'routes/catalog.js:110');
    await p.keyboard.press('Escape');
    await row.locator('.read').press('Enter'); await wait('aside .declaration');
    assert.equal(await p.locator('aside .declaration').count(),12);
    assert.match(await p.locator('aside .declaration').first().textContent(),/routes\/catalog.js:110/);
  }
  await p.setViewportSize(desktop);
  await p.goto(base+'/single');
  await wait('h1');
  assert.equal(await p.locator('#project').isVisible(),false);
  if (!sample.data.scope?.focusPr) await snap('single-map');
  if (damaged) {
    await p.goto(base+'/invalid#'+flow(damaged));
    await wait('.graph');
    await checkGraph(damaged,true);
    assert.equal(await p.locator('.view-choice').count(),0);
  }
  await p.goto(base+'/literal');
  assert.equal(await p.locator('h1').innerText(),literal);
  assert.equal(await p.locator('main img').count(),0);
  if (ticket) {
    await p.goto(base+'/scoped');
    await wait('.scope-note');
    assert.match(await p.locator('.scope-note').innerText(),/展示 1 \/ \d+ 个函数/);
    assert.equal(await p.locator('.wire').count(),1);
    assert.match(await p.locator('aside').innerText(),/已定位，目标在视图外/);
    await p.locator('.feature .read').first().click();
    await wait('.graph');
    await p.locator('[data-node]').first().click();
    await wait('.step.chosen');
    assert.match(await p.locator('aside').innerText(),/booking\.py::place/);
    assert.doesNotMatch(await p.locator('aside').innerText(),/未绑定仓内目标/);
    await p.locator('nav a[href="#pr"]').click(); await wait('.review-main');
    const scope=await p.locator('.hero').innerText();
    assert.match(scope,/所选范围 4 个文件/);
    assert.match(scope,/整个 PR 共 12 个文件 · \+63 \/ −5 行/);
    assert.match(scope,/2 个文件的类型暂不支持分析/);
    assert.match(scope,/1 个二进制文件仅计文件数/);
  }
  if (multi&&projects.length>1) {
    await show(null,'map',standalone);
    assert.equal(await p.locator('#project option').count(),projects.length);
    await p.locator('#project').focus();
    await p.keyboard.press('ArrowDown');
    await p.waitForURL(url=>url.searchParams.get('project')===projects[1].id);
    await wait('h1');
    assert.equal(await p.locator('h1').innerText(),projects[1].data.title);
    await p.goBack();
    await wait('h1');
    assert.equal(await p.locator('#project').inputValue(),projects[0].id);
  }
  for (const {id,data} of projects) {
    await show(id);
    assert.equal(await p.locator('h1').innerText(),data.title);
    let entries=await readIds();
    for (const key of entries) {
      assert.ok(!data.functions.find(f=>f.id===key)?.test,'test leaked into default map');
      if (data.entries?.length) assert.ok(data.entries.some(e=>e.id===key),'unexpected entry '+key);
    }
    if (data.entrySummary?.mode==='declared') {
      const name=multi?id+'-interfaces':'interfaces';
      const routes=data.entries.filter(e=>e.primary);
      const grouped=routes.length>6;
      const mdn=data.pin==='62867d7fb6d725a82d3d4115ed20029b26d8ff9783d5759a420d6018582d460b';
      const chains=data.diagnostics.filter(d=>d.registration?.binding==='middleware-chain');
      const pending=p.locator('.hero a[href="#findings?chains=1"]');
      assert.equal(await pending.count(),Number(!!chains.length));
      if (chains.length) {
        assert.ok((await pending.textContent()).includes('另 '+chains.length+' 条'));
        await pending.click(); await wait('.chain-evidence');
        assert.deepEqual(await p.locator('.chain-evidence .endpoint code').allTextContents(),chains.map(d=>d.registration.path||'空路径'));
        assert.equal(await p.locator('.wire,.group-wire').count(),0);
        await p.goBack(); await wait('.feature .read');
      }
      if (grouped) {
        await checkGroups(data,mdn);
        await snap(name+'-map');
        await p.locator('.reg-summary .toolbar .text-link').click(); await wait('.map .wire');
        entries=await readIds();
      }
      assert.deepEqual(entries,routes.slice(0,6).map(e=>e.id),'Default map must prefer declared handlers');
      await snap(name+(grouped?'-calls':'-map'));
      for (const [i,key] of entries.entries()) {
        const expected=routes[i].declarations, fn=data.functions.find(f=>f.id===key);
        const item=p.locator('.feature .read').nth(i);
        assert.equal(await item.locator('.endpoint').count(),Math.min(2,expected.length));
        for (const [j,d] of expected.slice(0,2).entries()) {
          assert.equal(await item.locator('.endpoint code').nth(j).innerText(),d.path||'空路径');
          assert.equal(await item.locator('.endpoint .pill').nth(j).innerText(),d.method);
        }
        await item.click();
        await wait('.hero .back');
        await wait('aside .declaration');
        assert.equal(await p.locator('aside .declaration').count(),expected.length);
        assert.equal(new URLSearchParams(new URL(p.url()).hash.split('?')[1]).get('f'),key);
        for (const [j,d] of expected.entries()) {
          const row=p.locator('aside .declaration').nth(j);
          assert.ok((await row.textContent()).includes(d.file+':'+d.line));
          if (d.prefix) assert.ok((await row.textContent()).includes('局部前缀 '+d.prefix));
        }
        if (i===0) {
          if (fn.cfg?.nodes?.length) await checkGraph(fn);
          await snap(name+'-flow');
          const source=p.locator('aside .declaration button.ref').first();
          if (await source.count()) {
            await source.click(); await wait('dialog[open]');
            assert.ok((await p.locator('dialog .srcrow.mark').first().innerText()).includes(String(expected[0].line)));
            await p.keyboard.press('Escape');
          }
        }
        await p.goBack(); await wait('.feature .read');
      }
      if (data.entries.length>routes.length) {
        await p.locator('a[href="#map?k=candidates"]').click();
        await wait('a.current[href="#map?k=candidates"]');
        assert.equal(await p.locator('.feature .read').count(),Math.min(6,data.entries.length));
        await snap(name+'-candidates');
      }
      const search=routes.flatMap(e=>e.declarations).find(d=>d.path);
      if (search) {
        await p.locator('#query').fill(search.method+' '+search.path);
        await wait('.feature .endpoint');
        assert.equal(await p.locator('.feature .endpoint code').first().innerText(),search.path);
      }
      await p.setViewportSize({width:390,height:844});
      await show(id); await snap(name+'-390-map');
      if (grouped) await checkGroups(data,mdn);
      await p.locator('.feature .read').first().click();
      await wait('.hero .back');
      await wait('aside .declaration'); await snap(name+'-390-flow');
      await p.setViewportSize(desktop); await show(id,grouped?'map?k=entry&p=0':'map');
    }
    if (data.scope?.focusPr) {
      const pr=data.pr, business=pr.direct.filter(d=>!d.test), tests=pr.direct.filter(d=>d.test);
      const affected=business.filter(d=>d.after&&data.entries?.some(e=>e.id===d.after.id));
      const first=affected.slice(0,3);
      const name=multi?id+'-focused':'focused';
      await snap(name+'-map');
      assert.ok((await p.locator('.scope-note').innerText()).includes(
        data.scope.focusPr.keptFunctions+' / '+data.scope.focusPr.functions));
      if (!data.entries?.some(e=>e.basis==='selected')) {
        assert.deepEqual(entries.slice(0,first.length),first.map(d=>d.after.id));
        for (const [i,d] of first.entries()) {
          const link=p.locator('.feature .read').nth(i);
          const box=await link.boundingBox();
          assert.ok(box.y+box.height<=desktop.height,d.id+' should be on screen');
          await link.click();
          await wait('aside');
          assert.equal(new URLSearchParams(new URL(p.url()).hash.split('?')[1]).get('f'),d.after.id);
          if (i===0) await snap(name+'-flow');
          await p.goBack();
          await wait('.feature .read');
        }
      }
      await p.locator('nav a[href="#pr"]').click(); await wait('.review-list');
      await snap(name+'-pr');
      assert.equal(await p.locator('.review-list > .item').count(),business.length);
      for (const [i,d] of business.slice(0,3).entries()) {
        const item=p.locator('.review-list > .item').nth(i);
        const fn=data.functions.find(f=>f.id===d.after?.id);
        if (fn?.title) assert.ok((await item.innerText()).includes(fn.title));
        await item.click();
        await wait('.review-main');
        if (d.assignments) {
          for (const [side,k] of [['before','removed'],['after','added']]) {
            const body=await p.locator('.review-main .delta.'+side).textContent();
            for (const r of d.assignments[k]) {
              assert.ok(body.includes(r.text),'missing assignment at L'+r.line);
              if (r.scope) assert.ok(body.includes(r.scope),'missing assignment scope');
            }
          }
          await snap(name+'-assignment-'+(i+1));
        }
        const indirect=d.assertions.find(a=>a.basis==='same-test');
        if (indirect) {
          const evidence=p.locator('.assertion-evidence').filter({hasText:'同一测试 L'+indirect.callLine+' 调用'}).first();
          assert.match(await evidence.innerText(),/后续断言关联待核实/);
          if (indirect.parameters?.length) {
            await evidence.locator('summary').click();
            for (const parameter of indirect.parameters) {
              assert.ok((await evidence.textContent()).includes(parameter.text));
            }
            await evidence.evaluate(el=>el.scrollIntoView({block:'center'}));
            await snap(name+'-parameters-'+(i+1));
          }
        }
      }
      if (tests.length) {
        assert.equal(await p.locator('.test-group .item').count(),tests.length);
        if (business.length) {
          assert.equal(await p.locator('.test-group[open]').count(),0);
          await p.locator('.test-group summary').click();
          await p.locator('.test-group .item').first().click();
          await wait('.test-group .item.selected');
          if (tests[0].after?.parameters?.length) {
            const parameters=p.locator('.review-main .after details').first();
            await parameters.locator('summary').click();
            assert.ok((await parameters.textContent()).includes(tests[0].after.parameters[0].text));
          }
          await snap(name+'-test');
        }
      }
      if (pr.unmapped.length) {
        await p.locator('.review-meta a[href="#pr?unmapped=1"]').click();
        await wait('.unmapped-list');
        assert.equal(await p.locator('.unmapped-list .item').count(),pr.unmapped.length);
        await snap(name+'-unmapped');
      }
      const caller=data.functions.find(f=>f.calls.some(c=>c.outside));
      if (caller) {
        const call=caller.calls.find(c=>c.outside);
        await visit(flow(caller,call.node));
        await wait('aside .outside-target');
        assert.ok((await p.locator('aside').textContent()).includes(call.target));
        await snap(name+'-outside');
      }
      await p.setViewportSize({width:390,height:844});
      await show(id); await snap(name+'-390-map');
      if (!data.entries?.some(e=>e.basis==='selected')) {
        for (const [i,d] of first.entries()) {
          const box=await p.locator('.feature .read').nth(i).boundingBox();
          assert.ok(box.y<844,d.id+' should start on the narrow first screen');
        }
      }
      await show(id,'pr'); await snap(name+'-390-pr');
      await p.setViewportSize(desktop); await show(id);
    }
    if (data.entries?.length) {
      const visible=await p.locator('.module .read').evaluateAll(els=>
        els.map(e=>new URLSearchParams(e.hash.split('?')[1]).get('m')));
      const links=data.entries.filter(e=>entries.includes(e.id)).flatMap(e=>
        e.modules.filter(m=>visible.includes(m)).map(m=>[e.id,m]));
      const actual=await p.locator('.wire').evaluateAll(els=>els.map(n=>[n.dataset.function,n.dataset.module]));
      assert.deepEqual(actual.sort(),links.sort(),id+' ungrounded module link');
    }
    const coverage=data.architecture?.coverage;
    if (coverage) {
      await p.locator('nav a[href="#findings"]').click();
      await wait('.coverage');
      const body=await p.locator('.coverage').textContent();
      assert.ok(body.includes('已检查 '+coverage.checkedCalls+' / '+coverage.calls+' 处调用'));
      assert.equal(await p.locator('.unclassified .item').count(),data.architecture.unclassified.length);
      assert.equal(await p.locator('.unchecked .item').count(),coverage.unchecked.length);
      for (const [i,site] of coverage.unchecked.entries()) {
        const row=await p.locator('.unchecked .item').nth(i).textContent();
        assert.ok(row.includes(site.file+':'+site.line));
        assert.ok(row.includes(site.targetFile+':'+site.targetLine));
        assert.ok(row.includes('未归层'));
      }
      if (coverage.unchecked.length||data.architecture.unclassified.length) await snap(id+'-layers');
      await show(id);
    } else assert.equal(await p.locator('.coverage-link').count(),0);
    if (id==='service') {
      assert.equal(entries.length,3);
      assert.match(await p.locator('.gap-band').innerText(),/QUARANTINE/);
      assert.match(await p.locator('.gap-basis').innerText(),/swollen.*映射表 L16.*KeyError/s);
      await p.locator('.gap-band .text-link').click();
      await wait('.step.chosen');
      assert.match(await p.locator('aside').innerText(),/KeyError/);
      assert.equal(await p.locator('.edge.gap').count(),1);
      assert.equal(await p.locator('[data-node]').filter({hasText:'KeyError'}).count(),0);
      await snap('service-missing-key');
      if (data.pr?.direct?.some(d=>d.entryPaths?.length)) {
        await show(id,'pr?paths=1');
        const chain=p.locator('.entry-path').first();
        assert.deepEqual(await chain.locator('.hop b').allInnerTexts(),['收件','分配存放区','判断设备状态']);
        assert.match(await chain.innerText(),/POST.*\/devices\/\{serial\}\/intake/s);
        await chain.locator('a.hop').nth(1).click();
        await wait('.step.chosen');
        assert.match(await p.locator('.step.chosen').innerText(),/grade\(/);
      }
    }
    for (const change of (data.pr?.direct||[]).filter(d=>d.entryPaths?.length||d.reading||d.responses)) {
      const uri='pr?'+new URLSearchParams({d:change.id});
      await visit(uri);
      if (change.responses) {
        for (const [field,side] of [['removed','before'],['added','after']]) {
          const column=p.locator('.review-main .split .delta.'+side).first();
          const text=await column.textContent();
          for (const r of change.responses[field]||[]) {
            assert.ok(text.includes(r.text),change.id+' '+side+' missing '+r.text);
            if (r.condition) assert.ok(text.includes(r.condition));
          }
        }
        await snap(id+'-responses');
      }
      if (change.reading) {
        const reading=change.reading;
        const expected=[reading.condition,...reading.true,...reading.false];
        assert.deepEqual(await p.locator('[data-reading-node]').evaluateAll(els=>els.map(e=>e.dataset.readingNode)),expected);
        const raw=data.functions.find(f=>f.id===change.after.id).cfg;
        for (const [i,key] of expected.entries()) {
          assert.equal(await p.locator('.reading-link code').nth(i).textContent(),raw.nodes.find(n=>n.id===key).text);
        }
        await snap(id+'-branch-reading');
        await p.locator('.reading-link').last().click();
        await wait('.step.chosen');
        assert.equal(await p.locator('.step.chosen').getAttribute('data-node'),expected.at(-1));
        await visit(uri);
      }
      if (change.entryPaths?.length) {
        await p.locator('.entry-paths summary').click();
        assert.equal(await p.locator('.entry-path').count(),change.entryPaths.length);
        for (const [i,path] of change.entryPaths.entries()) {
          const panel=p.locator('.entry-path').nth(i);
          for (const h of path.hops) assert.ok((await panel.textContent()).includes(h.file+':'+h.line));
        }
        await snap(id+'-entry-paths');
      }
    }
    mapped++;
    for (const f of data.functions) {
      await visit(flow(f));
      if (f.responses?.length) {
        const rows=await p.locator('aside .response-action').evaluateAll(els=>els.map(el=>({
          text:el.querySelector('.expression').textContent,body:el.textContent,
          node:el.querySelector('a')?.hash.split('?')[1],line:el.querySelector('button')?.dataset.line
        })));
        for (const r of f.responses) {
          const match=rows.find(row=>row.text===r.text||r.kind==='status'&&row.text.startsWith(r.text+'.'));
          assert.ok(match,f.id+' missing HTTP action '+r.text);
          if (r.condition) assert.ok(rows.some(row=>row.body.includes(r.condition)),f.id+' response condition');
        }
        for (const row of rows) {
          const facts=f.responses.filter(r=>r.text===row.text);
          assert.ok(facts.length,'response expression must have a source');
          if (row.node) assert.ok(facts.some(r=>r.node===new URLSearchParams(row.node).get('n')));
          if (row.line) assert.ok(facts.some(r=>r.line===Number(row.line)));
        }
        if (f.returns.length) assert.match(await p.locator('aside').textContent(),/函数返回与异常/);
      }
      if (f.observations?.length) {
        const rows=f.observations;
        const keys=await p.locator('[data-observation]').evaluateAll(els=>els.map(n=>n.dataset.observation));
        assert.deepEqual(keys,rows.map(r=>r.id));
        assert.match(await p.locator('.observations').innerText(),/本次分析未重跑/);
        const borrow=f.id==='desk.py::borrow';
        if (borrow) {
          assert.equal(keys.length,8);
          await snap('observations-borrow');
        }
        for (const [i,row] of rows.entries()) {
          await p.locator('[data-observation]').nth(i).click();
          await wait('.observation-detail');
          await settled();
          const observed=await p.locator('.observation-detail').textContent();
          const facts=[row.setup,row.request,row.response,data.observationSource.scope,
            ...row.changes.flatMap(c=>[c.field,c.before,c.after])];
          for (const fact of facts) assert.ok(observed.includes(fact),row.id+' omitted observation field');
          if (row.trace?.length) {
            const steps=p.locator('.observation-trace li');
            assert.equal(await steps.count(),row.trace.length);
            for (const [j,step] of row.trace.entries()) {
              const text=await steps.nth(j).textContent();
              for (const value of [step.label,step.event,step.file+':'+step.line]) assert.ok(text.includes(value));
            }
          }
          assert.equal(await p.locator('.edge.trace,.step.chosen').count(),0,'Record presented as a CFG walk');
          if (borrow&&i===1) {
            await snap('observations-waiting');
            await p.reload(); await wait('.observation-detail');
            assert.ok((await p.locator('.observation-detail').textContent()).includes(row.response));
            if (row.trace?.length) {
              const steps=p.locator('.observation-trace li');
              const location=row.trace.at(-1);
              if (data.excerpts?.[location.file]?.[location.line]) {
                await steps.last().locator('button.ref').click();
                await wait('dialog[open]');
                assert.match(await p.locator('#dialog-title').innerText(),/desk\.py:18/);
                assert.ok((await p.locator('dialog .srcrow.mark').innerText()).includes(
                  data.excerpts[location.file][location.line].trim()));
                await p.keyboard.press('Escape');
              }
            }
          }
        }
        await p.keyboard.press('Escape'); await p.locator('.observation-detail').waitFor({state:'hidden'});
        if (borrow) {
          await p.setViewportSize({width:390,height:844}); await settled();
          await snap('observations-390-borrow');
          await p.locator('[data-observation]').nth(1).click(); await wait('.observation-detail');
          await snap('observations-390-waiting');
          await p.setViewportSize(desktop); await visit(flow(f));
        }
      }
      if (!f.cfg?.nodes?.length) {
        assert.equal(await p.locator('[data-edge]').count(),0,f.id+' fabricated edges');
        continue;
      }
      await checkGraph(f);
      const gaps=data.findings.filter(a=>a.function===f.id&&a.kind==='unhandled-outcome'&&a.node);
      if (gaps.length) assert.ok(await p.locator('.edge.gap').count()>=gaps.length,f.id+' missing dangling arrow');
      if (f.view) {
        await visit(flow(f,null,'source'));
        await checkGraph(f,true);
        if (gaps.length) assert.ok(await p.locator('.edge.gap').count()>=gaps.length);
      }
    }
    console.log(id+' · '+data.functions.length+' functions, '+data.entries.length+' entries');
  }
  if (ticket) {
    await show('ticket');
    await snap('ticket-map');
    assert.equal(await p.locator('.wire.indirect').count(),1);
    const message=await p.locator('.gap-band').innerText();
    assert.match(message,/WAITING/);
    assert.match(message,/booking\.py:9/);
    assert.match(message,/counter\.py:8/);
    assert.match(message,/ledger\.remaining\(show\) <= 0 and show\["allow_queue"\]/);
    assert.match(message,/未匹配时隐式返回 None/);
    assert.match(await p.locator('.arch').innerText(),/2 处越层调用/);
    const purchase=ticket.data.functions.find(f=>f.id==='counter.py::purchase');
    await p.locator('.feature .read').filter({hasText:'购票'}).click();
    await wait('.edgeLabel.gap');
    await checkGraph(purchase);
    assert.equal(await p.locator('.step.implicit').count(),1);
    assert.equal(await p.locator('.edge.gap').count(),1);
    const decision=purchase.cfg.nodes.find(n=>n.kind==='match');
    const visible=await p.locator('.decision').first().innerText();
    assert.ok(decision.caption&&visible.includes(decision.caption)&&visible.includes(decision.text));
    await snap('ticket-flow');
    await p.locator('[data-view="source"]').click();
    await wait('.graph[data-mode="source"]');
    await checkGraph(purchase,true);
    await snap('ticket-source');
    await p.locator('[data-view="compact"]').click();
    await wait('.graph[data-mode="compact"]');
    await p.locator('.edgeLabel').filter({hasText:'SOLD_OUT'}).click();
    await wait('.trace-detail');
    assert.equal(await p.locator('.trace-detail .item').count(),4);
    await snap('ticket-trace');
    await p.locator('.trace-detail .item').nth(1).click();
    await wait('.graph[data-mode="source"]');
    await p.reload(); await wait('.step.chosen');
    assert.match(await p.locator('.step.chosen').innerText(),/BOOKED/);
    await p.goBack(); await wait('.trace-detail');
    await p.locator('.edgeLabel.gap').click();
    await wait('aside .source');
    await snap('ticket-evidence');
    assert.match(await p.locator('aside').innerText(),/return "WAITING"/);
    await p.locator('aside button.ref').first().click();
    await wait('dialog[open]');
    await p.keyboard.press('Escape');
    await p.locator('dialog').waitFor({state:'hidden'});
    await p.locator('nav a[href="#pr"]').click(); await wait('.review-main');
    await snap('ticket-pr');
    assert.match(await p.locator('.review-main .gap-band').innerText(),/未改动的调用方/);
    assert.equal(await p.locator('.arch-list .item').count(),3);
    await p.locator('.neighbor').filter({hasText:'购票'}).first().click();
    await wait('.step.chosen');
    assert.match(await p.locator('aside').innerText(),/counter\.py:8/);
    await p.locator('nav a[href="#findings"]').click(); await wait('.warning-list');
    await snap('ticket-architecture');
    await p.locator('.warning-list .item').filter({hasText:'依赖环'}).first().click();
    await wait('.step.chosen');
    assert.match(await p.locator('aside').innerText(),/ledger\.py:15/);
    await p.locator('.brand').click();
    await p.locator('.module .read').filter({hasText:'票务台账'}).click();
    await wait('aside h2:text("票务台账")');
    await snap('ticket-module');
    await p.keyboard.press('/');
    await p.keyboard.type('test_queue_record');
    await p.keyboard.press('Enter');
    await wait('h1:has-text("test_queue_record")');
    await show('ticket',flow(purchase,'s2'),standalone);
    await wait('aside .source');
    assert.match(await p.locator('aside').innerText(),/WAITING/);
    for (const width of [390,768]) {
      await p.setViewportSize({width,height:844});
      await show('ticket');
      await snap('ticket-'+width+'-map');
      await p.locator('.feature .read').filter({hasText:'购票'}).click();
      await wait('.edgeLabel.gap');
      await checkGraph(purchase);
      const clipped=await p.locator('.edgeLabel.gap .cut').evaluate(el=>el.scrollWidth>el.clientWidth);
      assert.equal(clipped,false,'Narrow layout clipped WAITING');
      await snap('ticket-'+width+'-flow');
      await p.locator('nav a[href="#pr"]').click(); await wait('.review-main');
      await snap('ticket-'+width+'-pr');
    }
    await p.setViewportSize(desktop);
  }
  if (projects.some(p=>p.id==='fix')) {
    await show('fix');
    assert.equal(await p.locator('.gap-band').count(),0);
    await p.locator('.feature .read').filter({hasText:'购票'}).click(); await wait('.step');
    assert.equal(await p.locator('.edgeLabel.gap').count(),0);
    assert.equal(await p.locator('.edgeLabel').filter({hasText:'WAITING'}).count(),1);
    await snap('fix-flow');
    await p.locator('nav a[href="#pr"]').click(); await wait('.review-main');
    await snap('fix-pr');
    assert.match(await p.locator('.review-main .after').innerText(),/WAITING/);
    assert.match(await p.locator('.review-meta').innerText(),/未再报告 4/);
    assert.equal(await p.locator('.review-main .missing').count(),0);
  }
  if (projects.some(p=>p.id==='library')) {
    await show('library');
    await snap('library-map');
    await p.locator('.feature .read').filter({hasText:'借书'}).click();
    await wait('.step');
    await snap('library-flow');
    await p.locator('aside .item').filter({hasText:'NOT_SAVED'}).first().click();
    await wait('.step.chosen');
    assert.ok(await p.locator('.edge.trace[stroke-dasharray]').count()>0);
    await snap('library-failure');
    await p.locator('nav a[href="#pr"]').click(); await wait('.review-main');
    assert.match(await p.locator('.srcrow.minus').first().innerText(),/UNAVAILABLE/);
    assert.match(await p.locator('.srcrow.plus').first().innerText(),/WAITING/);
    await snap('library-pr');
    await p.locator('.review-list .item').filter({hasText:'还书'}).first().click();
    await wait('.after:has-text("TRANSFERRED")');
  }
  if (projects.some(p=>p.id==='parcel')) {
    await show('parcel','flow?f=batch.py%3A%3Aprocess');
    await snap('parcel-loop');
    assert.equal(await p.locator('.edge.loop').count(),2);
    await p.locator('.edgeLabel.loop').first().click();
    await wait('.edgeLabel.loop.trace');
    assert.ok(await p.locator('.route a').count()>2);
  }
  if (projects.some(p=>p.id==='seat')) {
    await show('seat','model');
    await wait('[data-model-status="counterexample"]');
    assert.equal(await p.locator('[data-action-index]').count(),4);
    await snap('seat-counterexample');
    await p.locator('.toolbar .tabs a').last().click();
    await wait('[data-model-status="pass"]');
    assert.equal(await p.locator('[data-action-index]').count(),0);
    assert.doesNotMatch(await p.locator('main').innerText(),/反例/);
    await snap('seat-pass');
  }
  assert.deepEqual(errors,[]);
  console.log('PASS · '+mapped+' projects, '+graphs+' flow checks, '+edges+' drawn edge checks, no page errors or external requests');
} finally {
  await browser.close();
  server.close();
}
