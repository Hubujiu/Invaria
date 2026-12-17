// A deliberately small, non-executing abstract interpreter for the selected
// JavaScript declarations. No policy name, file hash or TLC verdict is an
// input to the extraction. Unrecognised forms are not assigned semantics.
import { body, lex } from './static.mjs';
import { requireFact as insist } from './inputs.mjs';

// Only local scalar names can vary in these declarations. They may not hide a
// parameter, a captured helper, the receiver or an intrinsic modelled below.
const reserved = new Set((
  'arguments eval await break case catch class const continue debugger default delete do else ' +
  'enum export extends false finally for function if implements import in instanceof interface ' +
  'let new null package private protected public return static super switch this throw true try ' +
  'typeof var void while with yield async ' +
  'stock request onRead sku qty initial counts receipts decide canDebit Atomics Number Object Map ' +
  'SharedArrayBuffer Int32Array Error RangeError'
).split(' '));

class Cursor {
  constructor(tokens, signature) {
    this.tokens = body(tokens,signature).slice(lex(signature).length,-1);
    this.at = 0;
  }
  get token() { return this.tokens[this.at]?.text; }
  take(...words) {
    for (const word of words) {
      const expected = lex(word);
      if (!expected.every((t,i) => this.tokens[this.at+i]?.text === t.text)) continue;
      this.at += expected.length;
      return word;
    }
    throw Error('Unsupported source expression at ' + (this.tokens[this.at]?.line || 'end') + ' · expected ' + words.join(' or '));
  }
  identifier() {
    const name = this.token;
    insist(name && /^[a-zA-Z_$][\w$]*$/.test(name),'identifier expected');
    this.at++;
    return name;
  }
  local(...outer) {
    const name = this.identifier();
    insist(!reserved.has(name) && !outer.includes(name),'invalid or shadowed binding ' + name);
    return name;
  }
  member(signature) {
    const decl = body(this.tokens,signature);
    insist(this.tokens[this.at] === decl[0],'unexpected member prefix ' + signature);
    this.at += decl.length;
  }
  end() { insist(this.at === this.tokens.length,'uninterpreted statement in selected scope'); }
}

// Reject top-level replacements of helpers and extra initialisation. A nested
// declaration or a method prefixed with static/async must not count as a match.
function requireModule(tokens, ...signatures) {
  let start = 0;
  for (const signature of signatures) {
    const decl = body(tokens,signature);
    insist(tokens[start] === decl[0],'unexpected source before ' + signature);
    start += decl.length;
  }
  insist(start === tokens.length,'uninterpreted module statements');
}

function requireBody(tokens, signature, statements) {
  const method = new Cursor(tokens,signature);
  method.take(statements);
  method.end();
}

function decision(c,locals,receiver) {
  // A local obtained before the await represents the saved reading. A fresh
  // local and evaluation of .available() in the continuation use current left.
  function operand() {
    if (c.token === receiver) {
      c.take(receiver+'.available(sku)');
      return 'current';
    }
    const symbol = c.identifier();
    insist(locals.has(symbol),'unresolved quantity ' + symbol);
    return locals.get(symbol);
  }
  while (c.token === 'const') {
    c.take('const');
    const fresh = c.local();
    insist(!locals.has(fresh),'shadowed local');
    c.take('='); const origin = operand(); c.take(';');
    locals.set(fresh, origin);
  }
  c.take('if (');
  const gate = operand();
  const rejectIf = c.take('<','<=');
  c.take('qty) return false;');
  c.take(receiver+'.setAvailable(sku,');
  const basis = operand();
  c.take('- qty); return true;');
  return { gate, basis, allow:rejectIf === '<' ? '>=' : '>', write:'set', pause:'await' };
}

function callbackEffect(entry,adapter) {
  const memory = lex(adapter);
  const factory = 'export function memoryStock(initial) {';
  requireModule(memory,factory);
  const init = new Cursor(memory,factory);
  init.take('const counts = new Map(Object.entries(initial)); const receipts = new Map(); return {');
  for (const signature of ['available(sku) {','setAvailable(sku, n) {','take(sku, qty) {',
    'once({ id, sku, qty }, decide) {','release(id) {']) {
    init.member(signature);
    init.take(',');
  }
  init.member('receipts() {');
  init.take('};');
  init.end();
  requireBody(memory,'available(sku) {','return counts.get(sku) ?? 0;');
  requireBody(memory,'setAvailable(sku, n) {',
    "if (!counts.has(sku) || !Number.isSafeInteger(n) || n < 0) throw new Error('Invalid stock'); counts.set(sku,n);");
  // Assumption: distinct new request IDs, so the previous-receipt arm is never taken.
  requireBody(memory,'once({ id, sku, qty }, decide) {',
    "const previous = receipts.get(id); if (previous) { if (previous.sku !== sku || previous.qty !== qty) throw new Error('Idempotency conflict'); return previous.state; } const state = decide() ? 'reserved' : 'rejected'; receipts.set(id, { id, sku, qty, state }); return state;");
  const tokens = lex(entry);
  const signature = 'export async function reserve(stock, request, onRead = () => {}) {';
  requireModule(tokens,signature);
  const c = new Cursor(tokens,signature);
  const locals = new Map();
  c.take('const { sku, qty } = request;');
  if (c.token === 'const') {
    c.take('const');
    const name = c.local();
    c.take('= stock.available(sku); await onRead(');
    insist(c.identifier() === name,'read value differs from callback argument');
    c.take(');');
    locals.set(name,'saved');
  } else c.take('await onRead(stock.available(sku));');
  c.take('return stock.once(request, () =>');
  let effect;
  if (c.token === '{') {
    c.take('{');
    effect = decision(c,locals,'stock');
    c.take('}');
  } else {
    c.take('stock.take(sku, qty)');
    const helper = new Cursor(memory,'take(sku, qty) {');
    effect = decision(helper,new Map(),'this');
    helper.end();
  }
  c.take(');');
  c.end();
  return effect;
}

function generatorEffect(entry, symbol) {
  const tokens = lex(entry);
  const cls = 'export class ReservedStock {';
  const helper = 'function canDebit(qty, remaining) {';
  requireModule(tokens,cls,helper);
  const stock = body(tokens,cls);
  const scope = new Cursor(tokens,cls);
  scope.take('#count = new Int32Array(new SharedArrayBuffer(4));');
  scope.member('constructor(reserved) {');
  requireBody(stock,'constructor(reserved) {',
    "if (!Number.isInteger(reserved) || reserved < 0 || reserved > 0x7fffffff) { throw new RangeError('Invalid reservation'); } Atomics.store(this.#count, 0, reserved);");
  scope.member('get reserved() {');
  const members = new Set(['constructor','reserved']);
  const generators = new Set();
  while (scope.token === '*') {
    const name = scope.tokens[scope.at+1]?.text;
    insist(/^[a-zA-Z_$][\w$]*$/.test(name) && !members.has(name),'invalid or duplicate generator declaration');
    scope.member('*'+name+'(qty) {');
    members.add(name);
    generators.add(name);
  }
  scope.end();
  insist(generators.size === 2 && generators.has(symbol),'expected two distinct generators including the selected declaration');
  requireBody(stock,'get reserved() {','return Atomics.load(this.#count, 0);');
  const debit = new Cursor(tokens,helper);
  debit.take('return Number.isSafeInteger(qty) && qty > 0 && qty');
  const allow = debit.take('<=','<') === '<=' ? '>=' : '>';
  debit.take('remaining;');
  debit.end();
  // The name locates the declaration, not the verdict. Its body determines the effect.
  const c = new Cursor(stock,'*'+symbol+'(qty) {');
  const binding = c.take('let','const');
  const snapshot = c.local();
  c.take('= this.reserved;');
  if (c.token === 'const') {
    c.take('const');
    const allowed = c.local(snapshot);
    c.take('= canDebit(qty, '+snapshot+'); yield '+snapshot+'; if (!'+allowed+') return false;');
    c.take('Atomics.sub(this.#count, 0, qty); return true;');
    c.end();
    return { gate:'saved', basis:'current', allow, write:'sub', pause:'yield', beforePause:true };
  }
  insist(binding === 'let','CAS retry needs a mutable snapshot binding');
  c.take('yield '+snapshot+'; while (canDebit(qty, '+snapshot+')) { const');
  const actual = c.local(snapshot);
  c.take('= Atomics.compareExchange(this.#count, 0, '+snapshot+', '+snapshot+' - qty);');
  c.take('if ('+actual+' === '+snapshot+') return true; '+snapshot+' = '+actual+'; } return false;');
  c.end();
  return { gate:'saved', basis:'saved', allow, write:'compareExchange', pause:'yield', recheck:true };
}

export function extractEffect(entry, adapter, method) {
  return adapter ? callbackEffect(entry,adapter) : generatorEffect(entry,method);
}

export function checkTransition(effect, before, after, edge) {
  const index = ['A','B'].indexOf(edge.actor);
  insist(index >= 0 && before.pc[index] !== 2,'invalid actor');
  const current = before.left;
  const saved = before.seen[index];
  const pc = [...before.pc], seen = [...before.seen], accepted = [...before.granted];
  let left = current, action, detail;
  if (pc[index] === 0) {
    action = 'Read';
    pc[index] = 1;
    seen[index] = current;
    detail = edge.actor + ' 读到 ' + current + '，在 ' + effect.pause + ' 处暂停。';
    if (effect.beforePause) detail += '判断结果已保存。';
  } else {
    insist(pc[index] === 1 || (pc[index] === 3 && effect.recheck && pc[1-index] === 2),
      'unexpected resume location');
    const value = effect.gate === 'saved' ? saved : current;
    const basis = effect.basis === 'saved' ? saved : current;
    const allowed = effect.allow === '>=' ? value >= 1 : value > 1;
    const source = effect.gate === 'current' ? '当前量' : (pc[index] === 3 ? '更新后的读数' : '保存的读数');
    pc[index] = 2;
    if (!allowed) {
      action = 'Reject';
      detail = source + '为 ' + value + '，未通过判断，余量维持 ' + current + '。';
    } else if (effect.write === 'compareExchange' && saved !== current) {
      action = 'Retry';
      seen[index] = current;
      pc[index] = 3;
      detail = '预期 ' + saved + ' ≠ 当前量 ' + current + '。保存实际值 ' + current + '，未扣减。';
    } else {
      action = 'Grant';
      left = basis - 1;
      // The Map implementation throws on a negative write; raw atomic sub does not.
      insist(effect.write !== 'set' || left >= 0,'unmodeled negative setter exception');
      accepted.push(edge.actor);
      accepted.sort();
      detail = source + '为 ' + value + '，写入 ' + basis + ' − 1 = ' + left + '。';
    }
  }
  const match = (a,b) => a.length === b.length && a.every((value,i) => value === b[i]);
  insist(action === edge.action && after.left === left && match(after.seen,seen) &&
    match(after.pc,pc) && match(after.granted,accepted),'transition disagrees with lexical effect · ' + edge.actor + ' ' + action);
  return detail;
}

export function linkEffects(mapping, graph) {
  const root = mapping.refs.read;
  const entry = mapping.source[root.key].text;
  const effect = extractEffect(entry, mapping.source.memory?.text, root.symbol.split('.').at(-1));
  const observations = graph.edges.map(edge => checkTransition(effect,graph.states[edge.from],graph.states[edge.to],edge));
  return { effect, observations };
}

