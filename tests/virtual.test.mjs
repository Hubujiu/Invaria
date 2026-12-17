import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { root } from '../lib/repository.mjs';
import { project } from '../model/saleor.mjs';
import { buildVirtual } from '../model/virtual.mjs';
import { behavior, orm, extensions } from '../scripts/domain-data.mjs';

const read = name => readFileSync(new URL('../' + name, import.meta.url));
const source = JSON.parse(gunzipSync(read('vendor/saleor-sources.json.gz')));
const record = JSON.parse(read('vendor/saleor-virtual.json'));
const data = {project,...extensions};
const snapshot = {rev:source.pin,code:source.code};
const supplement = {behavior,orm,code:{}};
const groups = buildVirtual(data,snapshot,supplement);
const all = Object.values(groups);

test('virtual groups select business parameters from three warehouse services, not entity methods', () => {
  assert.deepEqual(Object.keys(groups),['allocate','preorder','fulfill']);
  assert.ok(all.every(g => g.kind === 'virtual' && g.file === 'saleor/warehouse/management.py'));
  assert.ok(all.every(g => g.symbol === behavior.operations[g.id].symbol));
  assert.deepEqual(all.map(g=>g.fields.length),[5,4,2]);
  assert.deepEqual(all.map(g=>g.total),[10,4,4]);
  assert.deepEqual(all.map(g=>g.calls.length),[4,3,3]);
  assert.ok(all.every(g=>g.fields.every(f=>!['self','cls','site_settings','requestor'].includes(f.id))));
  assert.deepEqual(groups.allocate.routes.map(r=>r.chain),['checkout','draft']);
  assert.equal(groups.preorder.routes[0].branch,'preorderAllocate');
  assert.equal(groups.fulfill.routes[0].step,'package');
  assert.equal(groups.fulfill.fields[1].field,'quantity');
  assert.equal(groups.fulfill.fields[1].default,'False');
  assert.notEqual(groups.fulfill.symbol,behavior.operations.decrease.symbol);
});

test('positional values, keywords, multi-line expressions and actual defaults stay distinct', () => {
  const [payment,transaction,draft,local] = groups.allocate.calls;
  assert.equal(payment.bindings.channel.kind,'positional');
  assert.equal(payment.bindings.channel.text,'checkout_info.channel');
  assert.equal(payment.bindings.check_reservations.kind,'keyword');
  assert.equal(payment.bindings.check_reservations.text,'True');
  assert.equal(transaction.bindings.check_reservations.line,1311);
  const flag = draft.bindings.check_reservations;
  assert.deepEqual([flag.line,flag.end],[242,244]);
  assert.equal(flag.text.replaceAll(/\s+/g,''),'is_reservation_enabled(site_settings)');
  assert.deepEqual(draft.bindings.checkout_lines,{kind:'default'});
  assert.equal(groups.allocate.fields.find(f=>f.id==='checkout_lines').default,'None');
  assert.deepEqual([local.local,local.line],['increase_allocations',558]);
  assert.deepEqual(local.bindings.check_reservations,{kind:'default'});
  assert.equal(groups.preorder.calls[0].bindings.check_reservations.text,'is_reservation_enabled(site_settings)');
  assert.equal(groups.preorder.calls[1].bindings.check_reservations.text,'reservation_enabled');
});

test('virtual index rejects snapshot, code, call target, field, expression and declaration drift', () => {
  const build = r => buildVirtual(data,snapshot,supplement,r);
  for (const mutate of [
    r => { r.pin = 'older'; },
    r => { r.builder = 'different'; },
    r => { r.groups.allocate.calls.pop(); },
    r => { r.groups.fulfill.symbol = behavior.operations.decrease.symbol; },
    r => { r.groups.allocate.fields[2].id = 'requestor'; },
    r => { r.groups.allocate.fields[0].uses = [1]; },
    r => { r.groups.preorder.fields[3].default = 'True'; },
    r => { r.groups.preorder.calls[1].bindings.channel_slug.text = 'channel'; },
    r => { r.groups.allocate.calls[2].bindings.check_reservations.kind = 'default'; },
    r => { r.groups.fulfill.calls[1].line += 1; }
  ]) {
    const copy = structuredClone(record);
    mutate(copy);
    assert.throws(() => build(copy),assert.AssertionError);
  }
  const changed = {...supplement,code:{[groups.allocate.file]:'modified'}};
  assert.throws(() => buildVirtual(data,snapshot,changed),/source drift/);
});

test('every virtual parameter links to its declaration, uses and selected callers in both directions', () => {
  const files = Object.keys(source.code);
  const ui = new Function('DATA','S','btn','tag','icon','esc','short','ormButton','modal',
    read('ui/virtual.js').toString() + '\nreturn {virtualLinks,virtualSourceLinks,virtualDialog};');
  const button = (act,label) => '<button data-act="' + act + '">' + label + '</button>';
  const view = ui({lens:{virtual:groups}},{saleor:{keys:new Map(files.map((f,i)=>[f,i])),rev:source.pin}},
    button,s=>s,()=>'',String,s=>s.slice(0,7),()=>'',(title,body)=>title+body);
  for (const g of all) {
    const open = 'lc-virtual:'+g.id;
    for (const route of g.routes) assert.ok(view.virtualLinks({id:route.chain},route.step).includes(open));
    assert.ok(view.virtualSourceLinks(g.file,g.line).includes(open));
    for (const f of g.fields) {
      const target = open+':'+f.id;
      const html = view.virtualDialog(g.id,f.id);
      assert.ok(html.includes('lr-hit" data-member="'+f.id+'"'));
      assert.doesNotMatch(html,/undefined|\[object Object\]/);
      const paired = (file,line) => {
        assert.ok(html.includes('show-sfile:'+files.indexOf(file)+':'+line+'"'));
        assert.ok(view.virtualSourceLinks(file,line).includes(target),file+' L'+line+' → '+target);
      };
      paired(g.file,f.line);
      for (const line of f.uses) paired(g.file,line);
      for (const c of g.calls) paired(c.file,c.bindings[f.id].line ?? c.line);
    }
  }
  assert.equal(view.virtualLinks({id:'publish'},'productInput'),'');
  assert.equal(view.virtualSourceLinks('saleor/warehouse/models.py',547),'');
});

test('optional Python 3.12 verification reproduces the index without a Saleor checkout',
  {skip:!process.env.INVARIA_TEST_PYTHON && 'Set INVARIA_TEST_PYTHON to rerun the extractor'},()=>{
    const result = execFileSync(process.env.INVARIA_TEST_PYTHON,['-B','-X','utf8','scripts/index-virtual.py','--check'],
      {cwd:root,encoding:'utf8',timeout:20000});
    assert.ok(result.includes(source.pin));
  });
