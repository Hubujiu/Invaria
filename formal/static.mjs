// Narrow lexical contracts, deliberately limited to the pinned JavaScript examples.
// Unrecognised syntax, changed source or a missing dependency invalidates the mapping.
// Neither the analysed source nor a user-supplied expression is ever evaluated.
import { hashes, modes, paths, read, requireFact as check, revisions, sha } from './inputs.mjs';

export function sourceTexts() {
  return { ...JSON.parse(read('evidence/orbit.json')), atomic:read('../' + paths.atomic) };
}

export function lex(text) {
  // Preserve line-terminator effects even across comments. The selected grammar
  // always expects an operand for return/throw/yield, and async modifies a
  // function. Reject a restricted line break before discarding the trivia.
  // Template interpolation, regex literals and other unsupported syntax fail closed.
  const word = /(?:\s+|\/\/[^\n\r\u2028\u2029]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\r\n\u2028\u2029]|\\.)*"|'(?:[^'\\\r\n\u2028\u2029]|\\.)*'|#?[a-zA-Z_$][\w$]*|0[xX][0-9A-Fa-f]+|[0-9]+|\.\.\.|===|!==|=>|<=|>=|\?\?|\?\.|\|\||&&|[!<>+=?*:.(){},;\[\]-])/y;
  const tokens = [];
  let line = 1;
  for (let offset = 0; offset < text.length;) {
    word.lastIndex = offset;
    const match = word.exec(text);
    check(match, 'unsupported token at L' + line);
    const part = match[0];
    if (!/^(?:\s|\/)/.test(part)) {
      const prev = tokens.at(-1);
      if (prev && prev.line !== line) {
        check(!/^(?:return|throw|yield|async)$/.test(prev.text) && part !== '=>',
          'restricted line break between ' + prev.text + ' and ' + part + ' at L' + line);
      }
      tokens.push({ text:part, line });
    }
    offset = word.lastIndex;
    line += part.split(/\r\n|[\n\r\u2028\u2029]/).length - 1;
  }
  return tokens;
}

function findSpan(tokens, sample, role) {
  const pattern = lex(sample);
  const matches = [];
  for (let i = 0; i <= tokens.length - pattern.length; i++) {
    if (pattern.every((token,k) => token.text === tokens[i+k].text)) matches.push(i);
  }
  check(matches.length === 1, role + ' · expected one lexical match, got ' + matches.length);
  return { start:matches[0], end:matches[0] + pattern.length - 1 };
}

// Limit each match to one declaration body. Braces in string literals are inert.
export function body(tokens, signature) {
  const {start,end} = findSpan(tokens, signature, signature);
  let depth = 1;
  check(tokens[end].text === '{', 'bad declaration boundary');
  for (let i = end+1; i < tokens.length; i++) {
    if (tokens[i].text === '{') depth++;
    if (tokens[i].text === '}') depth--;
    if (depth === 0) return tokens.slice(start, i+1);
  }
  throw Error('Missing closing brace · ' + signature);
}

function countSuspensions(tokens, expected) {
  const observed = tokens.filter(t => t.text === 'await' || t.text === 'yield').map(t => t.text);
  check(observed.join(',') === expected, 'unexpected suspension point in selected declaration');
}

function buildEvidence(mode, all) {
  check(modes.includes(mode), 'unexpected policy');
  const atomic = mode === 'split' || mode === 'cas';
  const keys = atomic ? ['atomic'] : [mode,'memory'];
  const source = Object.fromEntries(keys.map(key => {
    const text = all[key];
    check(typeof text === 'string', 'missing source ' + key);
    return [key, { file:paths[key] || paths.reserve, text, hash:sha(text), commit:revisions[mode] || null }];
  }));
  const refs = {};
  const group = (key, signature, symbol, parent = null) => {
    const tokens = body(parent || lex(source[key].text), signature);
    const cite = (id, label, snippet, note) => {
      const {start,end} = findSpan(tokens, snippet, id);
      refs[id] = { key, label, note, symbol, first:tokens[start].line, last:tokens[end].line };
    };
    return { tokens, cite };
  };
  const actions = {};
  if (!atomic) {
    const entry = group(mode, 'export async function reserve(stock, request, onRead = () => {}) {','reserve');
    const reserve = entry.cite;
    countSuspensions(entry.tokens,'await');
    const memory = group('memory','export function memoryStock(initial) {','memoryStock');
    countSuspensions(memory.tokens,'');
    const method = (sig, key) => group('memory',sig, 'memoryStock.' + key, memory.tokens).cite;
    const once = method('once({ id, sku, qty }, decide) {','once');
    const write = method('setAvailable(sku, n) {','setAvailable');
    const available = method('available(sku) {','available');
    const take = method('take(sku, qty) {','take');
    memory.cite('create','共享计数', 'const counts = new Map(Object.entries(initial)); const receipts = new Map();',
      '以同一个内存对象为前提。初始 1 件和两个不同请求号由模型指定。');
    reserve('argument','请求参数','const { sku, qty } = request;', '假设两个调用传入同一键、每次请求 1 件。');
    reserve('read','读取与暂停', mode === 'base' ? 'await onRead(stock.available(sku));' :
      'const available = stock.available(sku); await onRead(available);',
      'await 会让出执行机会。调度可选择先恢复当前调用，或先让另一个请求读取。');
    available('available','同一计数','return counts.get(sku) ?? 0;', '读取这个键此刻的数量。');
    once('dispatch','同步决策',"const state = decide() ? 'reserved' : 'rejected'; receipts.set(id, { id, sku, qty, state }); return state;",
      '两个请求号不同，均走首次决策。回调立即执行，随后记录结果。');
    write('set','计数写入','counts.set(sku, n);','直接保存传入值。这个方法不检查读数是否过期。');
    const barrier = 'return stock.once(request, () => {';
    if (mode === 'fixed') {
      reserve('call','提交时调用','return stock.once(request, () => stock.take(sku, qty));',
        '早先读取的 available 在这里不参与扣减。');
      take('guard','当前值检查','if (this.available(sku) < qty) return false;',
        '用此刻的计数判断，余量不足就返回 false。');
      take('write','同步扣减','this.setAvailable(sku, this.available(sku) - qty); return true;',
        '在当前同步调用里读取、相减、写回。两个动作之间没有 await。');
    } else {
      reserve('call','提交入口', barrier, '决策回调传给 once，在当前的同步段内执行。');
      if (mode === 'base') {
        reserve('guard','同步重读','const current = stock.available(sku); if (current < qty) return false;',
          '恢复执行后重读同一键，用新值判断。');
        reserve('write','按新值写回','stock.setAvailable(sku, current - qty); return true;',
          '重读与写入处在同一个同步回调里。');
      } else {
        reserve('guard','旧值判断','if (available < qty) return false;',
          '回调用闭包中的 available 判断。这个值来自暂停之前。');
        reserve('write','按旧值写回','stock.setAvailable(sku, available - qty); return true;',
          '用旧值减去请求量。即便当前计数已为 0，仍可再写一次 0 并返回成功。');
      }
    }
    actions.Init = ['create', 'argument'];
    actions.Read = ['read','available'];
    actions.Grant = ['guard','write','call','dispatch','available','set'];
    actions.Reject = ['guard','call','dispatch','available'];
  } else {
    const stock = group('atomic','export class ReservedStock {','ReservedStock');
    const method = (sig, name) => group('atomic',sig,'ReservedStock.' + name,stock.tokens).cite;
    stock.cite('cell','共享计数','#count = new Int32Array(new SharedArrayBuffer(4));',
      '固定为同一实例、同一 32 位整数单元。');
    method('constructor(reserved) {','constructor')('init','初始写入', 'Atomics.store(this.#count, 0, reserved);',
      '初值来自参数。模型只取 reserved = 1。');
    method('get reserved() {','reserved')('load','原子读取','return Atomics.load(this.#count, 0);',
      '单次读取是原子操作，后续判断与写入不自动获得保护。');
    group('atomic','function canDebit(qty, remaining) {','canDebit').cite('guard','额度检查',
      'return Number.isSafeInteger(qty) && qty > 0 && qty <= remaining;',
      '本例 qty 恒为 1。只有剩余数量至少为 1 才通过。');
    const decision = group('atomic','*' + mode + '(qty) {','ReservedStock.' + mode,stock.tokens);
    countSuspensions(decision.tokens,'yield');
    const cite = decision.cite;
    if (mode === 'split') {
      cite('read','预先判断','const seen = this.reserved; const allowed = canDebit(qty, seen); yield seen;',
        '暂停时已经保存判断结果。另一个生成器可以在此时继续执行。');
      cite('deny','旧判断结果','if (!allowed) return false;',
        '恢复时复用先前的布尔值，未重新检查计数。');
      cite('write','原子减法','Atomics.sub(this.#count, 0, qty); return true;',
        '减法本身不可分割，但不会替调用者重查余量。');
      actions.Read = ['read','load','guard'];
      actions.Grant = ['deny','write','read','guard'];
      actions.Reject = ['deny','read','guard'];
    } else {
      cite('read','读取与暂停','let seen = this.reserved; yield seen;',
        '先保存预期值。生成器在 yield 处暂停。');
      cite('test','循环条件','while (canDebit(qty, seen)) {',
        '只有扣减量合法且余量足够，才尝试比较并交换。');
      cite('swap','比较并交换','const actual = Atomics.compareExchange(this.#count, 0, seen, seen - qty);',
        '仅当当前值等于预期值才写入。返回交换前的实际值。');
      cite('retry','冲突重查','if (actual === seen) return true; seen = actual;',
        '不匹配时保存实际值，回到循环条件重查。该同步段内没有新的 yield。');
      cite('deny','拒绝扣减','return false;', '循环条件不成立时不写入。');
      actions.Read = ['read','load'];
      actions.Grant = ['swap','retry','test','guard'];
      actions.Retry = ['swap','retry','test','guard'];
      actions.Reject = ['test','guard','deny'];
    }
    actions.Init = ['cell','init'];
  }
  // Separate the narrow syntactic observations from the hand-reviewed assumptions.
  for (const key of keys) check(source[key].hash === hashes[key], 'unreviewed source hash · ' + key);
  return { source, refs, actions };
}

export function inspectMapping(mode, all = sourceTexts()) {
  try { return { status:'pinned', ...buildEvidence(mode, all) }; }
  catch (error) { return { status:'unknown', reason:error.message }; }
}
