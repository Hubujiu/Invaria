import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildLens } from '../model/lens.mjs';
import { atomicRuns, orbitRuns, schedules, validateLens } from '../lib/lens.mjs';
import { ReservedStock } from '../examples/lens-atomic.mjs';
import { Transfer, Wallet } from '../examples/lens-transfer.mjs';
import { Account } from '../examples/lens-account.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url),'utf8').replaceAll('\r\n','\n');
const archive = JSON.parse(read('vendor/orbit-evidence.json'));
const lens = buildLens(archive);
const {cases,entities,evidence} = lens;
const modes = Object.fromEntries(cases.stock.modes.map(m => [m.id,m]));
const interleaved = ['ABAB','ABBA','BAAB','BABA'];
const sequences = ['AABB', ...interleaved, 'BBAA'];

test('lens references resolve to exact sources, with independent example and archived namespaces', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(lens)),lens);
  const references = new Set();
  function walk(value) {
    if (typeof value !== 'object' || !value) return;
    for (const [key,v] of Object.entries(value)) {
      if (key === 'code' || key === 'predicateCode') references.add(v);
      else walk(v);
    }
  }
  walk({cases,entities});
  assert.deepEqual(references,new Set(Object.keys(evidence)));
  for (const ref of Object.values(evidence)) {
    if (ref.origin === 'orbit-shop') {
      const revision = Object.values(archive.revisions).find(r => r.commit === ref.revision);
      assert.equal(ref.source,revision.sources[ref.file]);
    } else {
      assert.equal(ref.origin,'教学示例');
      assert.match(ref.file,/^examples\/lens-[a-z]+\.mjs$/);
      assert.equal(ref.source,read(ref.file));
      assert.equal(ref.revision,'');
    }
    assert.ok(ref.line > 0 && ref.source.split('\n')[ref.line - 1].trim());
  }
  assert.ok(entities.stock.links.some(l => l.entity === 'stockTable' && l.field === 'available'));
  assert.ok(entities.stockTable.links.some(l => l.entity === 'stock' && l.field === 'available'));
  for (const mode of Object.values(modes)) {
    const demo = ['split','cas'].includes(mode.id);
    assert.equal(mode.root,demo ? 'atomicStock' : 'stock');
    for (const item of [mode.guard,...mode.flows,...mode.runs.flatMap(r => r.steps)]) {
      assert.equal(evidence[item.code].origin,demo ? '教学示例' : 'orbit-shop');
    }
    const check = mode.flows.find(n => n.id === 'check');
    assert.deepEqual(check.branches.map(b => b.to),['yes','no']);
    const ref = evidence[check.predicateCode];
    assert.ok(ref.source.split('\n')[ref.line - 1].includes(check.predicate));
    const exits = mode.flows.filter(n => !n.branches.length).map(n => n.result);
    assert.deepEqual(exits,demo ? ['true','false'] : ['true · reserved','false · rejected']);
  }
});

test('a missing target, stale predicate, unreachable node or invalid line blocks an offline build', () => {
  for (const mutate of [
    l => { l.entities.stock.links[0].field = 'missing'; },
    l => { l.entities.transfer.actions[0].code = 'missing'; },
    l => { l.cases.payment.modes[0].guard.entity = 'unknownEntity'; },
    l => { l.cases.stock.modes[0].flows[2].predicate = 'available <= qty'; },
    l => { l.cases.stock.modes[0].flows[0].branches = []; },
    l => { l.cases.stock.modes[0].runs[0].steps[0].node = 'broken'; },
    l => { l.evidence.begin.line = 0; }
  ]) {
    const copy = structuredClone(lens);
    mutate(copy);
    assert.throws(() => validateLens(copy),assert.AssertionError);
  }
});

test('all five strategies cover exactly the six two-checkpoint schedules', () => {
  assert.deepEqual(schedules.toSorted(),sequences);
  assert.deepEqual(Object.keys(modes),['risk','fixed','base','split','cas']);
  for (const m of Object.values(modes)) {
    assert.deepEqual(m.runs.map(r => r.id).toSorted(),sequences);
    const failures = ['risk','split'].includes(m.id) ? interleaved : [];
    assert.deepEqual(m.runs.filter(r => r.failed).map(r => r.id).toSorted(),failures);
    for (const run of m.runs) {
      const {steps} = run;
      assert.equal(steps.map(s => s.actor).join(''),run.id);
      assert.deepEqual(run.overlap,interleaved.includes(run.id) ? {start:1,end:3} : null);
      for (const actor of ['A','B']) {
        const pair = steps.filter(s => s.actor === actor);
        assert.equal(pair.length,2);
        assert.equal(pair[0].node,'read');
        assert.ok(['yes','no'].includes(pair[1].node));
      }
      assert.deepEqual(steps.filter(s => s.risk).map(s => steps.indexOf(s)),run.failed ? [1,3] : []);
      assert.equal(steps.at(-1).held,run.failed ? 2 : 1);
      assert.equal(steps.at(-1).balance,run.failed && m.id === 'split' ? -1 : 0);
    }
  }
});

test('Orbit displays the two-connection SQLite observations, including zero balance on oversell', () => {
  for (const id of ['risk','fixed','base']) {
    const revision = archive.revisions[id];
    for (const run of modes[id].runs) {
      const archived = revision.report.runs.find(r => r.sequence === run.id);
      assert.deepEqual(run.steps.map(s => [s.actor,s.balance,s.held]),
        archived.trace.map(t => [t.client,t.balance,t.held]));
      assert.equal(run.failed,archived.receipts.every(r => r.state === 'reserved'));
    }
  }
  assert.match(modes.risk.runs[0].summary,/两张成功凭证/);
  assert.equal(modes.risk.model.status,'fail');
  assert.equal(modes.fixed.model.status,'pass');
  for (const id of ['base','split','cas']) assert.ok(!modes[id].model);
});

test('missing, stale, inconsistent or double-counted run evidence cannot be silently regenerated', () => {
  for (const mutate of [
    r => { r.report.commit = 'different'; },
    r => { r.sources['src/inventory/reserve.mjs'] += ' '; },
    r => { r.report.runs.pop(); },
    r => { r.report.runs[0] = r.report.runs[1]; },
    r => { r.report.runs[1].trace[3].held = 1; },
    r => { r.report.runs[1].receipts[1].state = 'rejected'; },
    r => { r.report.results[0].violations.pop(); }
  ]) {
    const copy = structuredClone(archive.revisions.risk);
    mutate(copy);
    assert.throws(() => orbitRuns(copy,'risk'),assert.AssertionError);
  }
  const mismatch = structuredClone(archive);
  mismatch.models.Atomic.inputs['Atomic.cfg'] = 'wrong';
  assert.throws(() => buildLens(mismatch),assert.AssertionError);
});

function debit(stock, operation, qty) {
  const actor = stock[operation](qty);
  const initial = stock.reserved;
  assert.deepEqual(actor.next(),{done:false,value:initial});
  return actor.next().value;
}

test('negative, empty, fractional and excessive requests never reduce reserved stock', () => {
  for (const n of [-1,0x80000000,NaN,0.5]) assert.throws(() => new ReservedStock(n), RangeError);
  for (const operation of ['split','cas']) {
    const stock = new ReservedStock(3);
    for (const qty of [-1,0,1.5,4,NaN,null,'1',Infinity,2**32]) {
      assert.equal(debit(stock,operation,qty),false);
      assert.equal(stock.reserved,3);
    }
    assert.equal(debit(stock,operation,3),true);
    assert.equal(stock.reserved,0);
    assert.equal(debit(stock,operation,1),false);
  }
});

test('CAS retries with the new balance, and rejects only if the remaining amount is insufficient', () => {
  for (const [requested,accepted,left] of [[1,true,1],[2,true,0],[3,false,2]]) {
    const stock = new ReservedStock(3);
    const delayed = stock.cas(requested);
    assert.equal(delayed.next().value,3);
    assert.equal(debit(stock,'cas',1),true);
    assert.deepEqual(delayed.next(),{done:true,value:accepted});
    assert.equal(stock.reserved,left);
  }
  assert.deepEqual(atomicRuns('split').find(r => r.sequence === 'ABAB').trace.map(s => s.balance),[1,1,0,-1]);
  assert.deepEqual(atomicRuns('cas').find(r => r.sequence === 'ABAB').trace.map(s => s.balance),[1,1,0,0]);
  for (const id of ['split','cas']) {
    assert.equal(modes[id].guard.entity,'atomicStock');
    assert.equal(modes[id].guard.field,'reserved');
  }
  const property = entities.atomicStock.fields.find(f => f.id === 'reserved');
  assert.match(property.summary,/Int32Array/);
  assert.match(evidence[property.code].source.split('\n')[evidence[property.code].line - 1],/SharedArrayBuffer/);
});

test('transfer never repeats payment, credit or compensation, and never refunds an unknown outcome', () => {
  for (const [reply,state,balances,refundable] of [
    ['accepted','settled',[70,30],false], ['declined','refund_pending',[70,0],true],
    ['timeout','unknown',[70,0],false], [undefined,'unknown',[70,0],false]
  ]) {
    const a = new Wallet(100), b = new Wallet(0);
    const transfer = new Transfer(a,b,30);
    assert.equal(transfer.credit(reply),false);
    assert.equal(transfer.compensate(),false);
    assert.equal(transfer.debit(),true);
    assert.equal(transfer.debit(),false);
    assert.equal(transfer.compensate(),false);
    assert.equal(transfer.credit(reply),reply === 'accepted');
    assert.equal(transfer.credit('accepted'),false);
    assert.equal(transfer.state,state);
    assert.deepEqual([a.balance,b.balance],balances);
    assert.equal(transfer.compensate(),refundable);
    assert.equal(transfer.compensate(),false);
    assert.equal(transfer.credit('accepted'),false);
    assert.equal(transfer.debit(),false);
    assert.deepEqual([a.balance,b.balance],refundable ? [100,0] : balances);
  }
});

test('payment traces expose both balances, middle layer and unresolved acknowledgements', () => {
  const expected = {
    failed:[70,0,'待退款'], compensate:[100,0,'已退款'], success:[70,30,'已到账'], unknown:[70,null,'待核对']
  };
  assert.deepEqual(cases.payment.modes.map(m => m.id),Object.keys(expected));
  for (const mode of cases.payment.modes) {
    const {steps} = mode.runs[0];
    assert.equal(mode.root,'transfer');
    assert.equal(steps[0].entity,'payer');
    assert.equal(steps.at(-1).entity,'transfer');
    const end = steps.at(-1);
    assert.deepEqual([end.payerBalance,end.payeeBalance,end.transferState], expected[mode.id]);
    if (mode.id === 'unknown') {
      assert.match(end.state,/待核对/);
      assert.equal(steps[2].payeeBalance,null);
      assert.ok(!mode.flows.some(n => n.id === 'refund'));
    }
  }
});

test('account update uses two scalar arguments with a virtual reading aid and no secret in the trace', () => {
  const account = new Account((...args) => args);
  assert.deepEqual(account.update('  example  ','example-value'),['example','example-value']);
  assert.equal(account.update(' ','example-value'),false);
  assert.equal(account.update('example',''),false);
  assert.equal(entities.credentials.kind,'virtual');
  assert.deepEqual(entities.credentials.fields.map(f => f.id),['name','password']);
  assert.ok(!entities.credentials.links.some(l => entities[l.entity].kind === 'table'));
  assert.deepEqual(cases.account.modes[0].runs.map(r => r.steps.at(-1).node),['save','reject']);
  assert.doesNotMatch(JSON.stringify(cases.account),/example-value|placeholder/);
});
