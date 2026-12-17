import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFormal } from '../formal/model.mjs';
import { read, checks, modes, sha, specInput } from '../formal/inputs.mjs';
import { parseGraph, parseLog } from '../formal/graph.mjs';
import { inspectMapping, sourceTexts, lex } from '../formal/static.mjs';
import { checkTransition, extractEffect } from '../formal/effects.mjs';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const model = buildFormal();
const {policies} = model;
const raw = JSON.parse(read('evidence/tlc.json'));
const failingOrders = ['ABAB','ABBA','BAAB','BABA'];

test('TLC graphs retain every reachable state, edge, schedule and source reference', () => {
  const expected = {
    risk:[13,14,4], fixed:[14,14,0], base:[14,14,0], split:[13,14,4], cas:[14,16,0]
  };
  for (const mode of modes) {
    const {states,edges,runs,inputs,mapping,reports,counterexamples} = policies[mode];
    assert.deepEqual([states.length,edges.length,counterexamples],expected[mode]);
    assert.equal(runs.length,6);
    assert.deepEqual(runs.filter(r=>r.failed.length).map(r=>r.order),counterexamples ? failingOrders : []);
    assert.equal(new Set(runs.flatMap(r=>r.ids)).size,states.length);
    assert.equal(new Set(runs.flatMap(r=>r.links)).size,edges.length);
    assert.deepEqual(specInput(mode).inputs,inputs);
    assert.equal(reports.NoStuck.remaining,0);
    assert.equal(reports.NoStuck.generated,edges.length+1);
    assert.equal(reports.NoStuck.distinct,states.length);
    assert.equal(mapping.status,'pinned');
    for (const op of ['Init',...new Set(edges.map(e=>e.action))]) {
      const [a,b] = model.lines[op];
      assert.ok(b>a && model.spec.split('\n')[a-1].startsWith(op));
      assert.ok(mapping.actions[op].length);
      for (const id of mapping.actions[op]) {
        const {key,first,last} = mapping.refs[id];
        const {text,hash} = mapping.source[key];
        assert.equal(sha(text),hash);
        assert.ok(first>0 && first<=last && last<text.split('\n').length);
      }
    }
    for (const key of checks) {
      const line = model.lines[key][0];
      assert.ok(model.spec.split('\n')[line-1].startsWith(key));
      assert.equal(reports[key].status,reports[key].failures.length ? 12 : 0);
      assert.equal(reports[key].witness,reports[key].failures.length ? 'ABAB' : null);
      assert.equal(sha(policies[mode].configs[key]),inputs[key]);
    }
  }
});

test('stale overwrite and split atomic decrement fail different predicates', () => {
  const final = policy => policy.states.find(state => state.failed.length);
  assert.deepEqual(final(policies.risk).failed,['NoOversell','Conservation']);
  assert.deepEqual(final(policies.split).failed,['NoOversell','NonNegative']);
  assert.equal(final(policies.risk).left,0);
  assert.equal(final(policies.split).left,-1);
  for (const key of ['fixed','base','cas']) {
    const terminals = policies[key].states.filter(s=>s.terminal);
    assert.ok(terminals.every(s=>s.granted.length===1 && s.left===0));
    assert.equal(policies[key].edges.some(e => e.action==='Retry'),key==='cas');
  }
});

test('CAS retries are same-call rechecks, never an extra independent scheduling choice', () => {
  const {runs,edges,states} = policies.cas;
  for (const r of runs) {
    const actions = r.links.map(i=>edges[i]);
    if (failingOrders.includes(r.order)) {
      const retry = actions[3], reject = actions[4];
      assert.equal(actions.length,5);
      assert.equal(retry.action,'Retry');
      assert.equal(reject.action,'Reject');
      assert.equal(retry.actor,reject.actor);
      const mid = states[retry.to], index = retry.actor==='A'?0:1;
      assert.equal(mid.pc[index],3);
      assert.equal(mid.pc[1-index],2);
      assert.equal(mid.seen[index],0);
      assert.equal(mid.outgoing.length,1);
    } else assert.equal(actions.length,4);
  }
  const serial = runs.find(r=>r.order==='AABB'), conflict = runs.find(r=>r.order==='ABAB');
  assert.notDeepEqual(serial.ids,conflict.ids);
  assert.equal(serial.ids.at(-1),conflict.ids.at(-1));
});

test('strict log parser rejects a misleading -continue success, wrong invariant, inconsistent exit or incomplete queue', () => {
  const {NoOversell:bad,NoStuck:good}=raw.results.risk.outputs;
  assert.throws(()=>parseLog(bad.log,0,'NoOversell'),/success/);
  assert.throws(()=>parseLog(good.log,12,'NoOversell'),/violation/);
  assert.throws(()=>parseLog(bad.log,12,'Conservation'),/violation/);
  assert.throws(()=>parseLog(good.log.replace('0 states left','3 states left'),0,'NoStuck'),/success/);
  const mixed=bad.log.replace(/\d+ states generated,.+/,good.log.split('\n')[2])+
    '\nModel checking completed. No error has been found.';
  assert.throws(()=>parseLog(mixed,0,'NoOversell'),/success/);
  assert.throws(()=>parseLog(mixed,12,'NoOversell'),/violation/);
});

test('unreachable, missing or modified states and inconsistent witnesses are rejected', () => {
  const tamper=fn=>{
    const data=structuredClone(raw.results.risk);
    fn(data);
    assert.throws(()=>parseGraph('risk',data),/SharedLimit/);
  };
  tamper(x=>x.dot=x.dot.replace(/^.+ -> .+$/m,''));
  tamper(x=>x.dot=x.dot.replace('left = 0','left = 9'));
  tamper(x=>x.dot=x.dot.replace('label="Grant"','label="Read"'));
  tamper(x=>x.dot=x.dot.replace(/^(.* -> .*?)$/m,'$1\n$1'));
  tamper(x=>x.dot+='\n827 [label="seen = <<2, 2>> left = 1 granted = {} pc = <<2, 2>>"];');
  tamper(x=>x.outputs.NoOversell.log=x.outputs.NoOversell.log.replace('left = 0','left = 1'));
  tamper(x=>x.inputs.model='0'.repeat(64));
  tamper(x=>x.outputs.Conservation=raw.results.fixed.outputs.Conservation);
});

test('lexical contracts fail closed on stale reads, bypassed guards, false comment matches and changed dependencies', () => {
  const cases=[
    ['risk','risk','available < qty','available <= qty'],
    ['fixed','memory','this.available(sku) < qty','false'],
    ['base','base','const current = stock.available(sku);','const current = 1;'],
    ['cas','atomic','seen = actual;', 'break; // seen = actual;'],
    ['cas','atomic','seen = actual;', "throw 'seen = actual;';"],
    ['cas','atomic','Atomics.compareExchange(this.#count, 0, seen, seen - qty)','this.#count[0] = seen - qty'],
    ['split','atomic','Atomics.sub(this.#count, 0, qty);','/* Atomics.sub(this.#count, 0, qty); */'],
    ['split','atomic','qty <= remaining','qty < remaining'],
    ['fixed','memory','this.setAvailable(sku, this.available(sku) - qty);','await pause(); this.setAvailable(sku, this.available(sku) - qty);'],
    ['risk','memory','counts.set(sku, n);','counts.set(sku, 1);'],
    ['cas','atomic','while (canDebit(qty, seen))','if (canDebit(qty, seen))']
  ];
  for (const [mode,key,oldText,newText] of cases) {
    const all=sourceTexts();
    assert.ok(all[key].includes(oldText),oldText);
    all[key]=all[key].replace(oldText,newText);
    const result=inspectMapping(mode,all);
    assert.equal(result.status,'unknown',oldText);
    assert.equal(result.actions,undefined);
    assert.match(result.reason,/lexical match|unexpected suspension point/);
  }
  const extra=sourceTexts();
  extra.fixed += '\n// review required\n';
  assert.match(inspectMapping('fixed',extra).reason,/unreviewed source hash/);
  assert.throws(()=>lex('const s = /abc/;'),/unsupported/);
});

test('viewer renders each step and source without executing a target or connecting to storage', () => {
  const script=readFileSync(new URL('../formal/view.js',import.meta.url),'utf8');
  const escape = text => String(text).replaceAll('<','&lt;').replaceAll('>','&gt;');
  const env={DATA:{formal:model},esc:escape,icon:()=>'',highlight:escape,
    filename:path=>path.split('/').at(-1), btn:(act,html,cls,label,attrs='')=>`<button class="${cls}" ${attrs}>${html}</button>`};
  vm.runInNewContext(script,env);
  for(const key of modes) {
    const p=policies[key];
    for(const r of p.runs) for(let i=0;i<r.ids.length;i++) {
      const path=key+'/'+r.order+'/'+i;
      const html=env.renderFormal(path);
      assert.ok(html.includes('S'+r.ids[i]+'　'));
      assert.equal((html.match(/data-fm-key="state-/g)||[]).length,p.states.length);
      assert.ok(html.includes('fm-ref-list'));
      assert.ok(!html.includes('undefined'));
      const spec=env.renderFormal(path+'/spec');
      assert.ok(spec.includes('<strong>'+(i?p.edges[r.links[i-1]].action:'Init')+'</strong>'));
      if(i) assert.ok(spec.includes(p.mapping.observations[r.links[i-1]]));
    }
  }
  assert.ok(env.renderFormal('risk/ABAB/4').includes('await onRead(available);'));
  assert.ok(env.renderFormal('__proto__/ABAB/4294967295/<script>').includes('旧值写回'));
});

test('source-only effects agree with all 72 transitions independently of policy names or hashes', () => {
  const {memory,risk,fixed,base,atomic} = sourceTexts();
  const effects = [
    extractEffect(risk,memory),
    extractEffect(fixed,memory),
    extractEffect(base,memory),
    extractEffect(atomic,null,'split'),
    extractEffect(atomic,null,'cas')
  ];
  assert.equal(effects[0].gate,'saved');
  assert.equal(effects[1].gate,'current');
  assert.deepEqual(effects[1],effects[2]);
  assert.equal(effects[3].beforePause,true);
  assert.equal(effects[3].basis,'current');
  assert.equal(effects[4].recheck,true);
  let count = 0;
  for(const [i,key] of modes.entries()) {
    const p=policies[key];
    for(const [j,e] of p.edges.entries()) {
      assert.equal(checkTransition(effects[i],p.states[e.from],p.states[e.to],e),p.mapping.observations[j]);
      count++;
    }
  }
  assert.equal(count,72);
  // Merely renaming a generator cannot change its extracted behaviour.
  const renamed=atomic.replace('*cas(qty)','*alternative(qty)');
  assert.deepEqual(extractEffect(renamed,null,'alternative'),effects[4]);
});

test('semantic disagreement is caught without fingerprints or execution', () => {
  const {memory,risk,base,atomic} = sourceTexts();
  function verify(effect,graph) {
    for(const edge of graph.edges) checkTransition(effect,graph.states[edge.from],graph.states[edge.to],edge);
  }
  const tooStrict=extractEffect(risk.replace('available < qty','available <= qty'),memory);
  assert.equal(tooStrict.allow,'>');
  assert.throws(()=>verify(tooStrict,policies.risk),/disagrees/);
  const oldRead=base.replace('await onRead(stock.available(sku));','const saved = stock.available(sku); await onRead(saved);')
    .replace('const current = stock.available(sku);','const current = saved;');
  const oldEffect=extractEffect(oldRead,memory);
  assert.equal(oldEffect.gate,'saved');
  assert.throws(()=>verify(oldEffect,policies.base),/disagrees/);
  verify(oldEffect,policies.risk);
  const noGuard=extractEffect(atomic,null,'split');
  assert.throws(()=>verify(noGuard,policies.cas),/disagrees/);
  assert.throws(()=>extractEffect(atomic.replace('seen = actual;','// seen = actual;'),null,'cas'),/Unsupported/);
  assert.throws(()=>extractEffect(atomic.replace('Atomics.sub(this.#count, 0, qty);','this.#count[0] = 0;'),null,'split'),/Unsupported/);
});

test('restricted JS line breaks cannot disappear into lexical trivia', () => {
  const {memory,risk,atomic} = sourceTexts();
  for (const br of ['\n','\r','\r\n','\u2028','\u2029']) {
    const lineComment = '// punctuation is not a token here' + br;
    assert.equal(lex('a ' + lineComment + 'b')[1].line,2);
    assert.equal(lex('a /*' + br + '*/ b')[1].line,2);
    assert.deepEqual(extractEffect(risk.replace('stock.once','stock.' + br + 'once'),memory),
      extractEffect(risk,memory));
    for (const gap of [br, lineComment, '/* block' + br + 'comment */']) {
      for (const [a,b] of [['return','stock.once'],['return','true;'],['return','false;'],
        ['async','function'],['()','=>']]) {
        const changed = risk.replace(a+' '+b,a+gap+b);
        assert.notEqual(changed,risk);
        assert.throws(()=>extractEffect(changed,memory),/restricted line break/);
      }
      assert.throws(()=>extractEffect(risk,memory.replace('throw new','throw'+gap+'new')),/restricted line break/);
      assert.throws(()=>extractEffect(risk,memory.replace('return {','return'+gap+'{')),/restricted line break/);
      const changed = atomic.replaceAll('yield seen','yield'+gap+'seen');
      assert.throws(()=>extractEffect(changed,null,'cas'),/restricted line break/);
      assert.throws(()=>extractEffect(changed,null,'split'),/restricted line break/);
    }
  }
  const commentOnly = risk.replace('return stock.once','return /* explanatory */ stock.once');
  assert.deepEqual(extractEffect(commentOnly,memory),extractEffect(risk,memory));
});

test('standalone extraction checks mutable CAS retries, local bindings and declaration receivers', () => {
  const {memory,risk,base,atomic} = sourceTexts();
  assert.throws(()=>extractEffect(atomic.replace('let seen','const seen'),null,'cas'),/mutable snapshot/);
  for (const name of ['qty','stock','sku','request','onRead','this','let','eval']) {
    assert.throws(()=>extractEffect(base.replaceAll('current',name),memory),/invalid or shadowed/);
  }
  for (const [before,after] of [
    ['actual','seen'],['actual','Atomics'],['seen','qty'],['seen','canDebit'],['seen','Atomics']
  ]) {
    assert.throws(()=>extractEffect(atomic.replaceAll(before,after),null,'cas'),/invalid or shadowed/);
  }
  assert.throws(()=>extractEffect(atomic.replaceAll('allowed','seen'),null,'split'),/invalid or shadowed/);
  assert.throws(()=>extractEffect(atomic.replace('*cas','async *cas'),null,'cas'),/uninterpreted/);
  assert.throws(()=>extractEffect(atomic.replace('*cas','static *cas'),null,'cas'),/uninterpreted/);
  for (const name of ['reserved','constructor','cas']) {
    assert.throws(()=>extractEffect(atomic.replace('*split','*'+name),null,'cas'),/duplicate generator|lexical match/);
  }
  assert.throws(()=>extractEffect(atomic.replace('*split','*extra(qty) {} *split'),null,'cas'),/two distinct generators/);
  assert.throws(()=>extractEffect('const Atomics = fake;\n'+atomic,null,'cas'),/unexpected source/);
  assert.throws(()=>extractEffect(atomic+'\nconst Number = fake;',null,'cas'),/module statements/);
  assert.throws(()=>extractEffect(atomic.replace('0, reserved','0, 0'),null,'cas'),/Unsupported/);
  assert.throws(()=>extractEffect(risk,memory.replace('available(sku) {','async available(sku) {')),/member prefix/);
  assert.throws(()=>extractEffect(risk,memory.replace('const counts','const Number = fake; const counts')),/Unsupported/);
  // Equivalent local renames remain analysable. The checks do not require exact spellings or file hashes.
  const renamed = atomic.replaceAll('seen','snapshot').replaceAll('actual','observed');
  assert.deepEqual(extractEffect(renamed,null,'cas'),extractEffect(atomic,null,'cas'));
});
