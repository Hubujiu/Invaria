// Explicit, offline acceptance of a labeled Saleor #20058 report. Never scans or runs Saleor.
// Usage: node tests/atlas-saleor.acceptance.mjs <existing output directory>
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

if(process.argv.length!==3){
  console.error('Usage: node tests/atlas-saleor.acceptance.mjs <existing output directory>');
  process.exit(2);
}
const read=name=>readFileSync(join(process.argv[2],name));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const fingerprint=value=>hash(JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v));
const report=JSON.parse(read('analysis.json')),manifest=JSON.parse(read('manifest.json'));
const {pr}=report,labels=JSON.parse(readFileSync(new URL('../examples/saleor-20058.labels.json',import.meta.url)));
const base='da46ac5af72c1e3c46b9297ab0b5a485b600e866',head='f2f4d44476e0237916c37ff3cffcda2e8b87af8e';
assert.deepEqual([manifest.base,pr.base,pr.head,report.pin],[base,base,head,head]);
assert.ok(report.excerpts&&report.beforeExcerpts,'Build the HTML report with excerpts for this acceptance check.');
for(const name of ['analysis.json','index.html','labels.template.json'])assert.equal(hash(read(name)),manifest.artifacts[name],name);

// Independent reference: git diff --no-ext-diff --no-textconv --numstat BASE HEAD.
const checkout='saleor/checkout/complete_checkout.py',order='saleor/order/calculations.py';
const discounts='saleor/graphql/checkout/tests/mutations/test_checkout_complete_with_transactions.py';
const calculations='saleor/order/tests/test_calculations.py';
const expected={
  [checkout]:[14,2],
  'saleor/checkout/tests/test_checkout_complete.py':[117,0],
  'saleor/checkout/tests/test_order_from_checkout.py':[94,0],
  [discounts]:[55,0],
  'saleor/graphql/order/tests/mutations/test_order_discount.py':[5,1],
  [order]:[7,4],
  [calculations]:[73,0]
};
assert.equal(pr.files.length,7);
const sum=(rows,k)=>rows.reduce((total,r)=>total+r[k],0);
assert.deepEqual(Object.fromEntries(pr.files.map(f=>[f.file,[sum(f.hunks,'count'),sum(f.hunks,'oldCount')]])),expected);
const stats=pr.summary;
assert.deepEqual([stats.files,stats.addedLines,stats.deletedLines],[7,365,7]);
assert.deepEqual([stats.totalFiles,stats.totalAddedLines,stats.totalDeletedLines],[7,365,7]);

// Two independent hashes per revision. Hash the map of path -> sha256(Git blob), then
// path -> ordered [line number, original line text] pairs selected by git diff --unified=0.
const snapshots={
  before:['2c84bd84190ba2d6880bc1fe42250adcce1f04e15d56063cc80b38b7e48bbef9',
          'a414552c3268e7cf5f6f712e70c7179f45c43c943b8838ec97aa0aa1314ac16e'],
  after: ['cb53b06b0944fed59fb4e92b4aeaef5da450ce23013d9e414ac4efe125968ed3',
          'bee51bc130e6b9eb68c66aa374d2f2a7b212d6fa21ba32c4d08043de77fcdcfa']
};
const unmapped=[];
for(const side of ['before','after']){
  const old=side==='before',sources=old?report.beforeSources:report.sources;
  const excerpts=old?report.beforeExcerpts:report.excerpts;
  const hashes={},edits={},unclaimed=new Set();
  for(const {file,hunks} of pr.files){
    hashes[file]=sources[file];
    edits[file]=[];
    for(const h of hunks){
      const start=old?h.oldLine:h.line,size=old?h.oldCount:h.count;
      for(let n=start;n<start+size;n++){
        const text=excerpts[file]?.[n];
        assert.equal(typeof text,'string',side+' '+file+':'+n);
        edits[file].push([n,text]);
        unclaimed.add(file+':'+n);
      }
    }
  }
  assert.deepEqual([fingerprint(hashes),fingerprint(edits)],snapshots[side],side+' Git evidence');
  const claim=(file,line)=>assert.ok(unclaimed.delete(file+':'+line),'Unknown or duplicate edit '+file+':'+line);
  for(const row of pr.direct)for(const line of row[side]?.lines||[])claim(row[side].file,line);
  for(const gap of pr.unmapped.filter(r=>r.side===side)){
    for(let n=gap.line;n<=gap.end;n++){
      claim(gap.file,n);
      unmapped.push(excerpts[gap.file][n]);
    }
  }
  assert.equal(unclaimed.size,0,side+' unaccounted edits');
}
assert.equal(unmapped.filter(s=>s==='').length,12);
assert.equal(unmapped.filter(s=>/^from .* import /.test(s)).length,4);
assert.equal(unmapped.length,16);

// Labels describe the original definitions. Entry inference, diagnostics and candidate
// counts can evolve without changing these arithmetic and source facts.
assert.equal(report.inputHashes.labels,fingerprint(labels));
const functions=new Map(report.functions.map(f=>[f.id,f]));
for(const [id,name] of Object.entries(labels.functions))assert.equal(functions.get(id)?.title,name.title,id);
for(const [id,name] of Object.entries(labels.modules))assert.equal(report.modules.find(m=>m.id===id)?.title,name.title,id);
const changes=new Map(pr.direct.map(row=>[row.id,row]));
const prep=checkout+'::_prepare_order_data',create=checkout+'::_create_order_from_checkout';
const recalc=order+'::_recalculate_with_plugins';
assert.deepEqual(pr.direct.filter(r=>!r.test).map(r=>r.id).sort(),[prep,create,recalc].sort());
assert.equal(pr.direct.filter(r=>r.test).length,9);
for(const row of pr.direct)assert.equal(functions.get(row.id)?.symbol,row.symbol,row.id);
for(const [id,line] of [[prep,715],[create,1518],[recalc,548]]){
  const row=changes.get(id),tax='saleor/tax/calculations/__init__.py::get_taxed_undiscounted_price';
  assert.ok(row.calls.added.some(c=>c.line===line&&c.target===tax),id);
  const value=row.assignments.added.find(a=>a.line===line);
  assert.match(value.text,/undiscounted_shipping_price = get_taxed_undiscounted_price\(/);
  assert.ok(functions.get(id).cfg.nodes.some(n=>n.id===value.node&&n.line===line));
  assert.ok(row.assignments.added.some(a=>/undiscounted_total = .*\+ undiscounted_shipping_price/.test(a.text)));
}
const delta=changes.get(recalc);
const prior=delta.assignments.removed.find(a=>a.line===509),next=delta.assignments.added.find(a=>a.line===536);
assert.match(prior.scope,/try L500/);
assert.match(prior.text,/undiscounted_subtotal \+= line_total\.undiscounted_price/);
assert.doesNotMatch(next.scope||'',/try/);
assert.match(next.text,/undiscounted_subtotal \+= line\.undiscounted_total_price/);
assert.match(delta.assignments.added.find(a=>a.line===548).text,/shipping_tax_rate or Decimal\(0\)/);
const later=delta.assertions.find(a=>a.callLine===700&&a.line===707&&a.file===calculations);
assert.ok(later&&later.basis==='same-test'&&later.confidence==='candidate');
assert.match(later.text,/order\.undiscounted_total == TaxedMoney/);
assert.deepEqual(later.parameters.map(p=>[p.line,p.end]),[[640,648],[649,649]]);
assert.match(later.parameters[0].text,/True, Decimal\("65\.04"\), Decimal\("80\.00"\)/);
assert.match(later.parameters[0].text,/False, Decimal\("80\.00"\), Decimal\("98\.40"\)/);
assert.match(later.parameters[1].text,/shipping_discount.*Decimal\(0\), Decimal\(5\)/);
const api=pr.direct.find(r=>r.file===discounts);
const params=api.after.parameters.find(p=>p.line===2159&&p.end===2167);
assert.match(params.text,/True, 32\.52, 40\.00/);
assert.match(params.text,/False, 40\.00, 49\.20/);
for(const field of ['expected_net','expected_gross'])assert.ok(api.assertions.some(a=>a.text.includes(field)));
console.log('Saleor #20058 · 7 files, +365/−7 · 3 application functions, 9 test definitions · labels, arithmetic, parameters and unmapped lines verified.');
