import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { execFileSync, spawnSync } from 'node:child_process';
import { checkout, git, inspect, root, run, sha, verifySnapshot, withArchive, preflight } from '../lib/repository.mjs';

const read = path => readFileSync(join(root,path),'utf8');
const { revisions, models }=JSON.parse(read('vendor/orbit-evidence.json'));
const { base, risk, fixed, criteria, payment }=revisions;
const html=read('index.html');
const script=html.split(/<script[^>]*>/).at(-1).split('</script>')[0];
const saleor=JSON.parse(gunzipSync(readFileSync(join(root,'vendor/saleor-index.json.gz'))));
const saleorCase=JSON.parse(read('vendor/saleor-case.json'));
const checkoutSaleor=join(root,'output/sources/saleor');
const hasSaleor=existsSync(join(checkoutSaleor,'.git'));
const norm=s=>s.replaceAll('\r\n','\n');
const statuses=report=>report.results.map(r=>[r.id,r.status,r.count]);
const fails=report=>report.results.filter(t=>t.status!=='pass').map(t=>t.id);
const reach=(repo,ref)=>git(repo,'rev-parse',ref);

test('the standalone artifact matches its source, evidence, and compressed index',()=>{
  new Function(script);
  assert.match(html,/<meta name="invaria" content="offline">/);
  assert.doesNotMatch(html,/<(?:script|link)[^>]*(?:src|href)=["']https?:/i);
  for(const file of ['core','shell','graph','inspector','pages','saleor','routes','change','coverage','dialogs','evidence','guide','events'])
    assert.ok(norm(script).includes(norm(read('ui/'+file+'.js'))),'Rebuild after editing ui/'+file+'.js');
  const fixture=new Function(script.split('// UI state is independent')[0]+'\nreturn {DATA,ARCHIVE}')();
  assert.deepEqual(fixture.DATA.revisions,revisions);
  assert.deepEqual(fixture.DATA.saleorCase,saleorCase);
  assert.deepEqual(fixture.DATA.coverage,JSON.parse(read('vendor/coverage.json')));
  assert.deepEqual(fixture.DATA.models,models);
  assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(fixture.ARCHIVE,'base64'))),saleor);
});

test('all five Git candidates reproduce the checked-in SQLite outcomes and input hashes',()=>{
  withArchive(dir=>{
    for(const [id,r] of Object.entries(revisions)) {
      assert.equal(reach(dir,'refs/remotes/origin/'+r.branch),r.commit);
      checkout(dir,r.commit);
      const view=inspect(dir,base.commit);
      assert.equal(view.clean,true);
      assert.equal(view.fingerprint,r.fingerprint,id);
      assert.deepEqual(view.sources,r.sources);
      assert.deepEqual(view.changed,r.changed);
      const report=verifySnapshot(dir,view,base.commit);
      assert.equal(report.ok,['base','fixed'].includes(id),id);
      assert.equal(report.exitCode,report.ok?0:1);
      assert.equal(report.dirty,false);
      assert.deepEqual(report.inputs,r.report.inputs);
      assert.deepEqual(report.policyChanges,r.policyChanges);
      assert.deepEqual(report.results,r.report.results);
      assert.deepEqual(report.runs,r.report.runs);
      assert.deepEqual(report.retry,r.report.retry);
      assert.equal(report.gaps.length,0);
    }
  });
});

test('nonnegative balances do not prevent issuing a second receipt',()=>{
  const unsafe=risk.report, safe=fixed.report;
  assert.deepEqual(fails(unsafe),['INV-01']);
  assert.deepEqual(unsafe.runs.map(r=>r.sequence),['AABB','ABAB','ABBA','BAAB','BABA','BBAA']);
  assert.ok(unsafe.runs.every(r=>r.trace.every(x=>x.balance>=0)));
  assert.deepEqual(unsafe.runs.filter(r=>r.trace.at(-1).held>1).map(r=>r.sequence),
    ['ABAB','ABBA','BAAB','BABA']);
  assert.ok(safe.runs.every(r=>r.trace.at(-1).balance===0&&r.trace.at(-1).held===1&&r.trace.at(-1).confirmed===1));
  assert.deepEqual(fails(payment.report),['ORD-01']);
  assert.deepEqual(fails(criteria.report),[]);
  assert.equal(criteria.report.ok,false);
  assert.deepEqual(criteria.policyChanges,['checks/scenarios.mjs','spec/rules.json']);
  assert.ok(criteria.report.runs.some(r=>r.trace.at(-1).held>1));
});

test('the downloadable patch applies cleanly to the unsafe tree and yields exactly the fixed source',()=>{
  withArchive(dir=>{
    checkout(dir,risk.commit);
    execFileSync('git',['apply','-'],{cwd:dir,input:fixed.patch+'\n'});
    const view=inspect(dir,base.commit);
    assert.equal(view.commit,risk.commit);
    assert.equal(view.clean,false);
    assert.equal(view.fingerprint,fixed.fingerprint);
    assert.equal(verifySnapshot(dir,view,base.commit).ok,true);
  });
});

test('a dirty checkout at the very same HEAD invalidates the previous evidence',()=>{
  withArchive(dir=>{
    checkout(dir,fixed.commit);
    const clean=inspect(dir,base.commit);
    const file='src/inventory/reserve.mjs';
    writeFileSync(join(dir,file),risk.sources[file]);
    const changed=inspect(dir,base.commit);
    assert.equal(changed.commit,clean.commit);
    assert.notEqual(changed.fingerprint,clean.fingerprint);
    assert.equal(changed.clean,false);
    assert.throws(()=>verifySnapshot(dir,clean,base.commit),/源码已改变/);
    const result=verifySnapshot(dir,changed,base.commit);
    assert.equal(result.dirty,true);
    assert.deepEqual(fails(result),['INV-01']);
  });
});

test('unmapped source, changed policy and missing checks cannot silently pass',()=>{
  withArchive(dir=>{
    checkout(dir,fixed.commit);
    const newFile='src/unknown.mjs';
    writeFileSync(join(dir,newFile),'export const unmodeled=true;\n');
    const view=inspect(dir,base.commit);
    assert.notEqual(view.fingerprint,fixed.fingerprint);
    assert.ok(view.changed.some(f=>f.path===newFile&&f.untracked));
    const report=verifySnapshot(dir,view,base.commit);
    assert.equal(report.ok,false);
    assert.deepEqual(report.gaps,[newFile]);
    const spec=JSON.parse(view.sources['spec/rules.json']);
    writeFileSync(join(dir,'spec/rules.json'),JSON.stringify(spec.slice(1)));
    assert.ok(inspect(dir,base.commit).policyChanges.includes('spec/rules.json'));
    assert.throws(()=>run(dir,'checks/gate.mjs',['--base',base.commit]),/Missing or duplicated rule bindings/);
  });
});

test('the protected path recomputes decisions in its own clone',()=>{
  for(const r of [risk,criteria,payment,fixed]) {
    const actual=preflight(base.commit,r.commit);
    assert.equal(actual.ok,r===fixed);
    if(r===fixed) assert.ok(actual.log.includes('PASS '+fixed.commit+' '+fixed.fingerprint));
    else assert.match(actual.log,/^BLOCKED/);
    if(r===criteria)assert.match(actual.log,/Review policy changes first/);
  }
});

test('only a valid candidate can actually fast-forward a disposable test branch',()=>{
  // --apply is confined to a new archive clone. Never use the working checkout here.
  withArchive(dir=>{
    checkout(dir,base.commit);
    git(dir,'switch','--quiet','-c','demo-main');
    for(const [k,v] of Object.entries({bad:risk,weak:criteria,regression:payment,good:fixed})) {
      git(dir,'branch',k,v.commit);
      const result=spawnSync(process.execPath,['checks/merge.mjs',k,'--apply'],
        {cwd:dir,encoding:'utf8',timeout:26000,windowsHide:true});
      assert.equal(result.status,v===fixed?0:1,result.stderr);
      assert.equal(reach(dir,'refs/heads/demo-main'),v===fixed?fixed.commit:base.commit);
      assert.equal(git(dir,'status','--porcelain'),'');
    }
  });
});

test('offline execution uses the same business behavior on the in-memory adapter',async()=>{
  const offline=new Function(script.split('// UI state is independent')[0]+'\nreturn OFFLINE')();
  // SQLite enumerates receipts by ID and Map uses insertion order. The order
  // of operations in the trace, including the winner, must still match exactly.
  const byId=r=>({...r,receipts:r.receipts.toSorted((a,b)=>a.id.localeCompare(b.id))});
  for(const [id,r] of Object.entries(revisions)) {
    const out=await offline[id](r.sources,JSON.parse(r.sources['spec/rules.json']));
    assert.deepEqual(statuses(out),statuses(r.report));
    assert.deepEqual(out.runs.map(byId),r.report.runs.map(byId));
    assert.deepEqual(byId(out.retry),byId(r.report.retry));
  }
});

test('model reports refer to the bundled specification, independent of the candidate gate',()=>{
  for(const [id,model] of Object.entries(models)){
    assert.equal(model.status,id==='Stale'?'fail':'pass');
    assert.match(model.log,id==='Stale'?/Invariant NoOversell is violated/:/No error has been found/);
    for(const [file,hash] of Object.entries(model.inputs))assert.equal(sha(base.sources['spec/'+file]),hash);
  }
  assert.equal(models.Stale.distinct,12);
  assert.equal(models.Atomic.distinct,14);
});

test('all map edges and five guided source anchors point to the indexed snapshot',()=>{
  assert.equal(saleor.rev,'b53cd6818e1bfa31037f27285a248bd89aa1dd06');
  assert.equal(saleor.files.length,4743);
  assert.equal(saleor.parsed,4397);
  assert.deepEqual(saleor.errors,[]);
  let count=0;
  for(const [src,deps] of Object.entries(saleor.edges)){
    assert.ok(saleor.files[src].endsWith('.py'));
    assert.equal(new Set(deps.map(d=>d[0])).size,deps.length);
    for(const [target,line] of deps) {
      assert.ok(saleor.files[target].endsWith('.py'));
      assert.ok(line>0&&line<=saleor.sizes[src]);count++;
    }
  }
  assert.equal(count,17178);
  assert.equal(saleor.total,count);
  const tour=new Function(read('ui/saleor.js')+'\nreturn saleorPath')();
  const anchors=['complete_checkout(','complete_checkout_with_payment(','allocate_stocks(','raise InsufficientStock(','pytest.raises(InsufficientStock)'];
  assert.equal(new Set(tour.map(p=>p.file)).size,4);
  tour.forEach((p,i)=>assert.ok(saleor.code[p.file].split('\n')[p.line-1].includes(anchors[i]),p.file));
});

test('Saleor regression #19876 and the independently swept two-warehouse cases are distinguished',()=>{
  const c=saleorCase;
  assert.equal(sha(readFileSync(join(root,'scripts/saleor-case.py'))),c.runner);
  assert.equal(c.cases.length,2);
  assert.deepEqual(c.cases.map(d=>[d.stock,d.before.observed,d.after.observed]),[[[2,1],3,3],[[2,2],2,4]]);
  assert.equal(c.cases[1].before.accepted,false);
  assert.equal(c.cases[1].after.accepted,true);
  assert.match(c.cases[1].before.sql,/SUM\(DISTINCT/);
  assert.doesNotMatch(c.cases[1].after.sql,/SUM\(DISTINCT/);
  for(const k of ['before','after']) {
    assert.equal(c.matrix[k].length,49);
    const mismatch=c.matrix[k].filter((x,i)=>x!==Math.floor(i/7)+i%7);
    assert.equal(mismatch.length,k==='before'?6:0);
  }
  assert.ok(saleor.code[c.testPath].split('\n')[c.testLine-1].includes(c.testName));
});

test('the local Saleor Git objects back the file index and isolated ORM experiment',{skip:!hasSaleor},()=>{
  const c=saleorCase;
  assert.equal(reach(checkoutSaleor,saleor.rev),saleor.rev);
  assert.deepEqual(git(checkoutSaleor,'ls-tree','--name-only','-r',saleor.rev).split('\n'),saleor.files);
  assert.equal(reach(checkoutSaleor,c.commit+'^'),c.base);
  for(const [key,rev,path] of [['before',c.base,c.path],['after',c.commit,c.path],
    ['model',c.commit,'saleor/warehouse/models.py'],['test',c.commit,c.testPath]]){
    assert.equal(reach(checkoutSaleor,rev+':'+path),c.blobs[key]);
  }
  for(const [key,code] of Object.entries(saleor.code)) {
    assert.equal(sha(git(checkoutSaleor,'show',saleor.rev+':'+key).replace(/^\uFEFF/,'')),sha(code.trimEnd()),key);
  }
});
test('a surviving multi-item cancellation bug is caught under a separately versioned rule', async()=>{
  const {evaluateCoverage}=await import('../lib/coverage.mjs');
  const {snapshots:s,fault,extension,observer}=evaluateCoverage();
  const saved=JSON.parse(read('vendor/coverage.json'));
  assert.equal(fault,saved.fault);
  assert.equal(extension,saved.extension);
  assert.equal(observer,saved.observer);
  for(const [name,entry] of Object.entries(s)){
    const artifact=saved.snapshots[name];
    assert.equal(entry.evidence.fingerprint,artifact.evidence.fingerprint);
    assert.deepEqual(entry.evidence.results,artifact.evidence.results);
    assert.deepEqual(entry.rows,artifact.rows);
    assert.equal(entry.evidence.ok,name!=='repeated');
  }
  assert.equal(s.control.tree,s.expanded.tree);
  assert.equal(s.broken.tree,s.repeated.tree);
  assert.deepEqual(fails(s.repeated.evidence),['ORD-02']);
  assert.deepEqual(s.broken.rows.map(x=>x.correct),[true,false,false]);
  assert.deepEqual(s.broken.rows[1].balances,[3,1,2,2]);
  assert.deepEqual(s.control.rows[1].balances,[3,1,3,3]);
  const id=x=>x.evidence.commit;
  assert.equal(preflight(id(s.control),id(s.broken)).ok,true);
  assert.match(preflight(id(s.control),id(s.expanded)).log,/Review policy changes first/);
  assert.match(preflight(id(s.expanded),id(s.repeated)).log,/BLOCKED ORD-02/);
});
