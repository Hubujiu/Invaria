import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const read=file=>readFileSync(file,'utf8').replaceAll('\r\n','\n');
const template=read(join(root,'skills/invaria-flow/templates/atlas.html'));
function decode(html){
  const raw=html.match(/<script id="payload" type="application\/json">([\s\S]+?)<\/script>/)?.[1];
  assert.ok(raw && !raw.includes('<'));
  assert.equal(html.replace(raw,'/*PROJECT_DATA*/')===template,true,'Rebuild atlas.html after a template change');
  const gallery=JSON.parse(raw);
  assert.equal(gallery.schema,'invaria-gallery/1');
  return new Map(gallery.projects.map(p=>[p.id,p.data]));
}

test('the shipped gallery preserves missing outcomes, unchanged consumers, both revisions and conditional evidence',()=>{
  const views=decode(read(join(root,'atlas.html')));
  const change=views.get('ticket'),fix=views.get('fix');
  assert.equal(change.pin,fix.pr.base);
  assert.equal(change.pr.summary.introduced,4);
  assert.equal(fix.pr.summary.resolved,4);
  assert.equal(fix.findings.length,0);
  assert.ok(change.pr.candidates.some(c=>c.id==='counter.py::purchase'));
  assert.ok(!change.pr.direct.some(c=>c.id==='counter.py::purchase'));
  const buy=change.functions.find(f=>f.id==='counter.py::purchase');
  assert.equal(buy.view.nodes.length,5);
  assert.equal(buy.cfg.nodes.length,7);
  assert.ok(buy.view.nodes.some(n=>n.kind==='implicit'));
  assert.ok(!buy.view.edges.some(e=>e.condition==='WAITING'));
  assert.ok(change.findings.some(f=>f.function===buy.id&&f.kind==='unhandled-outcome'&&f.value==='WAITING'));
  const library=views.get('library');
  assert.equal(library.entries.length,3);
  assert.equal(library.observationSource.pin,library.pin);
  assert.equal(library.functions.flatMap(f=>f.observations||[]).length,17);
  assert.equal(library.functions.find(f=>f.id==='desk.py::borrow').observations.length,8);
  assert.deepEqual(views.get('seat').models.map(m=>m.status),['counterexample','pass']);
  const coffee=views.get('graphql').graphqlFields;
  assert.equal(coffee.length,9);
  const counts=coffee.filter(row=>row.kind==='query' && row.name==='lotCount');
  assert.deepEqual(Object.fromEntries(counts.map(row=>[row.schema.file,row.target])),{
    'roastery/gateway.py':'roastery/gateway.py::TastingDesk.resolve_lot_count',
    'roastery/archive.py':'roastery/archive.py::Query.resolve_lot_count'
  });
  const service=views.get('service');
  assert.equal(service.entrySummary.mode,'declared');
  assert.equal(service.entrySummary.declarations,3);
  assert.equal(service.entries.filter(e=>e.primary).length,3);
  assert.ok(service.findings.some(f=>f.value==='QUARANTINE' && f.file==='intake/api.py'));
  assert.deepEqual(service.pr.direct.map(d=>d.id),['intake/api.py::grade']);
  assert.equal(service.pr.summary.introduced,1);
  assert.equal(service.pr.summary.addedLines,2);
  const path=service.pr.direct[0].entryPaths.find(p=>p.side==='after');
  assert.equal(path.entry,'intake/api.py::receive');
  assert.deepEqual(path.hops.map(h=>[h.line,h.target]),[
    [27,'intake/api.py::destination'],[15,'intake/api.py::grade']
  ]);
  const quote=service.functions.find(f=>f.id==='charges/api.ts::quote');
  assert.ok(quote.responses.some(r=>r.line===13 && r.kind==='status' && r.status===400));
  assert.ok(quote.responses.some(r=>r.line===15 && r.method==='json' && r.status==null));
  const release=service.functions.find(f=>f.id==='pickup/api.go::release');
  assert.ok(release.responses.some(r=>r.method==='WriteHeader' && r.line===18 && r.status==null));
  const stock=views.get('stock');
  assert.equal(stock.engines[0].name,'tree-sitter');
  const monitors=stock.functions.flatMap(f=>(f.guards || []).map(g=>[f.symbol,g.kind,g.monitor,g.line,g.end]));
  assert.deepEqual(monitors,[
    ['Stock.reserve','synchronized','this',16,22],
    ['Stock.available','synchronized','this',24,26]
  ]);
  const submit=stock.functions.find(f=>f.symbol==='Checkout.submit');
  assert.ok(submit.calls.some(c=>c.target==='Stock.java::Stock.reserve' && c.line===13));
  const fixtures={service:'rough-service',languages:'rough-polyglot',web:'rough-web',go:'rough-go',
    router:'rough-router',graphql:'rough-graphql',stock:'stock-java'};
  for(const [id,folder] of Object.entries(fixtures)){
    const data=views.get(id);
    assert.deepEqual(data.skipped,[]);
    for(const [path,hash] of Object.entries(data.sources)){
      const raw=readFileSync(join(root,'examples',folder,path));
      assert.equal(createHash('sha256').update(raw).digest('hex'),hash,folder+'/'+path);
    }
  }
});

test('verify all released atlas inputs and the exact HTML without optional compilers', {skip:!python},()=>{
  execFileSync(python,['-B','-X','utf8','scripts/atlas-lock.py'],{cwd:root,timeout:20000});
});

test('rederive every core diagram from its pinned source offline', {skip:!python}, t=>{
  const folder=mkdtempSync(join(tmpdir(),'invaria-gallery-'));
  t.after(()=>rmSync(folder,{force:true,recursive:true,maxRetries:3}));
  const file=join(folder,'core.html');
  execFileSync(python,['-B','-X','utf8','scripts/build-atlas.py','--core','--output',file],{cwd:root,timeout:60000});
  const shipped=decode(read(join(root,'atlas.html'))),current=decode(read(file));
  assert.deepEqual([...current.keys()],['ticket','fix','library','parcel','seat','graphql']);
  for (const [id,fresh] of current){
    const actual=shipped.get(id);
    // Local breadth-first verification can compare the model, trace and result.
    // An independent external replay remains opt-in and has its own pinned check.
    for (const m of [...fresh.models,...actual.models]){
      for (const k of ['checker','checkerVersion','checkerSha256','crossCheck','external']) delete m[k];
    }
    assert.equal(JSON.stringify(actual)===JSON.stringify(fresh),true,'Rebuild stale example '+id);
  }
});
