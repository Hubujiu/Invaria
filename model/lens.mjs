// Entity identity is independent of the route that opened it. Teaching examples
// have their own source namespace and never supply evidence for an Orbit commit.
import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { sha } from '../lib/repository.mjs';
import { atomicRuns, orbitRuns, validateLens } from '../lib/lens.mjs';
import { Transfer, Wallet } from '../examples/lens-transfer.mjs';
import { Account } from '../examples/lens-account.mjs';
import { buildVirtual } from './virtual.mjs';

function citations(revisions) {
  const evidence = {};
  function add(file, source, origin, revision, anchors) {
    const lines = source.split('\n');
    for (const [id, label, text] of anchors) {
      const matches = lines.flatMap((s,i) => s.includes(text) ? [i + 1] : []);
      assert.equal(matches.length, 1, 'Ambiguous or stale lens anchor: ' + file + ' / ' + text);
      assert.ok(!Object.hasOwn(evidence, id));
      evidence[id] = { file, line:matches[0], source, label, origin, revision };
    }
  }
  function orbit(mode, file, anchors) {
    const {sources, commit} = revisions[mode];
    add(file, sources[file], 'orbit-shop', commit, anchors);
  }
  function example(name, anchors) {
    const file = 'examples/lens-' + name + '.mjs';
    const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8').replaceAll('\r\n','\n');
    add(file, source, '教学示例', '', anchors);
  }
  const adapter = 'src/inventory/sqlite.mjs';
  for (const mode of ['risk','base']) {
    assert.equal(revisions[mode].sources[adapter], revisions.fixed.sources[adapter]);
    assert.equal(revisions[mode].sources['src/inventory/index.mjs'], revisions.fixed.sources['src/inventory/index.mjs']);
  }
  orbit('fixed', adapter, [
    ['adapter','库存适配器','function openStock('],
    ['stockTable','库存表定义','TABLE IF NOT EXISTS stock('],
    ['balance','库存列与非负约束','CHECK(available >= 0)'],
    ['receipt','预占凭证表','TABLE IF NOT EXISTS receipt('],
    ['receiptId','请求号与数量','CHECK(qty > 0)'],
    ['receiptState','凭证状态','CHECK(state IN'],
    ['available','按商品读取余额','SELECT available FROM stock'],
    ['begin','取得写事务','BEGIN IMMEDIATE'],
    ['set','用给定值覆盖余额','UPDATE stock SET available = ? WHERE'],
    ['take','条件检查与扣减','AND available >= ?'],
    ['changes','仅修改一行时成功','.run(qty, sku, qty).changes'],
    ['once','先查已有凭证','const previous = find.get(id)'],
    ['saveReceipt','保存预占结果','INSERT INTO receipt']
  ]);
  orbit('fixed', 'src/inventory/index.mjs', [
    ['request','预占参数','async reserve(request, onRead)'],
    ['requestId','请求编号校验','typeof request.id'],
    ['sku','商品标识校验','typeof request.sku'],
    ['qty','数量须为正整数','!Number.isSafeInteger(request.qty)']
  ]);
  const reserve = 'src/inventory/reserve.mjs';
  orbit('risk', reserve, [
    ['riskRead','事务前读数','const available = stock.available'],
    ['riskCheck','沿用旧余额','if (available < qty)'],
    ['riskWrite','从旧值扣减并写回','stock.setAvailable']
  ]);
  orbit('fixed', reserve, [
    ['fixedRead','预览库存','const available = stock.available'],
    ['fixedTake','提交时调用条件扣减','stock.take(']
  ]);
  orbit('base', reserve, [
    ['baseRead','预览库存','await onRead('],
    ['baseCheck','事务内重读','const current = stock.available'],
    ['baseReject','不足则拒绝','if (current < qty)'],
    ['baseWrite','从新值扣减','stock.setAvailable']
  ]);
  orbit('base', 'spec/Reservation.tla', [
    ['model','TLA+ · 旧读数与当前值','IF Atomic THEN available ELSE seen[c]']
  ]);
  example('atomic', [
    ['atomic','预留库存类','class ReservedStock'],
    ['count','共享整数存储','#count = new Int32Array('],
    ['remaining','原子读取预留余量','Atomics.load('],
    ['allowed','请求量必须在预留范围内','Number.isSafeInteger(qty)'],
    ['splitCheck','保存判断结果','const allowed = canDebit'],
    ['splitReject','判断失败','if (!allowed) return false'],
    ['split','无条件原子减','Atomics.sub('],
    ['casCheck','冲突后重新检查','while (canDebit('],
    ['cas','比较并交换','Atomics.compareExchange('],
    ['casWin','更新成功','if (actual === seen) return true']
  ]);
  example('transfer', [
    ['wallet','钱包类','class Wallet'],
    ['amount','金额与余额校验','Number.isSafeInteger(amount)'],
    ['pay','付款出账','this.balance -= amount'],
    ['receive','钱包入账','this.balance += amount'],
    ['transfer','转账协调记录','class Transfer'],
    ['pending','付款成功，等待回执',"this.state = 'pending'"],
    ['credit','处理收款回执','credit(reply)'],
    ['settled','收款成功',"this.state = 'settled'"],
    ['declined','收款被拒',"this.state = 'refund_pending'"],
    ['unknown','未收到可靠回执',"this.state = 'unknown'"],
    ['refund','仅允许明确失败后退款',"this.state !== 'refund_pending'"],
    ['refunded','资金退回付款方','this.payer.receive(']
  ]);
  example('account', [
    ['account','账户类','class Account'],
    ['credentials','两个独立形参','update(name, password)'],
    ['name','用户名校验','typeof name'],
    ['password','密码校验','typeof password'],
    ['save','委托保存','this.save(name.trim(), password)']
  ]);
  return evidence;
}

const member = (id, name, symbol, summary, code) => ({id,name,symbol,summary,code});
const link = (entity, field, label) => ({entity,field,label});
const entity = (name, symbol, kind, summary, code, fields, actions, links) =>
  ({name,symbol,kind,summary,code,fields,actions,links});
const entities = {
  stock:entity('库存','stock','entity',
    'Orbit Shop 用 openStock() 返回的对象访问库存。一个商品编号对应一行，两个连接共享同一数据库。','adapter',[
      member('sku','商品编号','sku','定位同一商品。当前两个请求都购买 book。','sku'),
      member('available','可用库存','available(sku)','按商品读取的可用件数，来自 SQLite 的 INTEGER 列。两次都写回 0 仍可能放行两张凭证。','available')
    ],[
      member('reserve','库存预占','reserve','库存服务的独立函数接收 stock。这里链接条件扣减版，提交时判断可用量。','fixedTake'),
      member('once','凭证事务','once','BEGIN IMMEDIATE 取得写事务，检查请求号、执行判断并保存凭证。不同请求号仍需校验库存。','once'),
      member('set','余额覆盖','setAvailable','直接写入调用方提供的数值。旧值也可以通过非负约束。','set'),
      member('take','条件扣减','take','同一条 UPDATE 检查 available ≥ qty 并扣减。更新恰好一行才返回 true。','take')
    ],[
      link('stockTable','available','对应列 · stock.available'),
      link('receipt','state','预占结果 · receipt.state'),
      link('request','qty','请求数量 · qty')
    ]),
  stockTable:entity('库存表','stock','table',
    'SQLite 表。库存适配器按 sku 读写 available。','stockTable',[
      member('sku','主键','sku','商品编号，每个编号只有一行。','balance'),
      member('available','可用件数','available','INTEGER NOT NULL，CHECK 只约束余额非负。','balance')
    ],[
      member('update','条件更新','UPDATE','用写入时的余额检查条件，未命中则不扣减。','take')
    ],[link('stock','available','库存 · 可用库存'),link('receipt','sku','凭证按商品编号关联')]),
  receipt:entity('预占凭证','receipt','table',
    '每个请求号一行。reserved 才占用库存，rejected 表示未获批准。','receipt',[
      member('id','请求号','id','同一请求重试复用凭证，参数有变化则报冲突。','receiptId'),
      member('sku','商品编号','sku','这张凭证对应的商品。','receiptId'),
      member('qty','占用件数','qty','预占成功的凭证按此数量计入已占库存。','receiptId'),
      member('state','凭证状态','state','判断返回 true 时记为 reserved，false 时记为 rejected。取消可变为 released。','receiptState')
    ],[member('record','结果登记','once','在同一事务内写入凭证与库存决策。','saveReceipt')],
    [link('stock','once','库存 · 凭证事务'),link('stockTable','sku','对应商品库存'),link('request','id','来自预占请求')]),
  request:entity('预占请求','request','entity',
    '调用方传入一个对象。请求号用于去重，商品编号和数量决定预占内容。','request',[
      member('id','请求号','id','本例 A 和 B 的请求号不同。','requestId'),
      member('sku','商品编号','sku','本例两个请求指向同一商品。','sku'),
      member('qty','请求件数','qty','必须为正的安全整数。非法参数在预占前抛出 TypeError。','qty')
    ],[],[link('stock','reserve','交给库存服务'),link('receipt','id','对应预占凭证')]),
  atomicStock:entity('预留库存','ReservedStock','class',
    '教学类。两个请求共用一个原子计数器，初始有 1 件已预留库存可供扣减。这里没有数据库。','atomic',[
      member('reserved','预留余量','reserved','共享内存 Int32Array 中的 32 位整数。单次原子减不保护先前的判断，CAS 仅在预期值未变时更新。','count'),
      member('qty','请求量','qty','扣减参数须为正整数，且不得超过当前预留余量。','allowed')
    ],[
      member('split','分开判断和扣减','split','通过检查后其他请求仍可改变余量。Atomics.sub 每次都减，可能得到负数。','split'),
      member('cas','比较并交换','cas','只在余量与预期相同时写入新值。失败时取得当前值，重新检查请求量。','cas')
    ],[]),
  payer:entity('付款方 A','Wallet','class',
    '教学钱包，初始余额 100 元。付款后由转账记录跟踪 B 的应答。','wallet',[
      member('balance','付款余额','balance','付款扣除 30 元，确认拒收且退款完成后恢复。','pay')
    ],[
      member('pay','付款','pay','检查金额和余额后扣款。此时收款方尚未确认。','pay'),
      member('refund','退款入账','receive','转账记录确认拒收后，退回原付款方。','refunded')
    ],[link('transfer','debit','转账记录 · 出账'),link('payee','receive','收款方 B')]),
  payee:entity('收款方 B','Wallet','class',
    '教学钱包，初始余额 0 元。收款结果决定下一步。','wallet',[
      member('balance','收款余额','balance','明确受理时才增加 30 元。超时需要核对到账结果。','receive')
    ],[
      member('receive','收款','receive','协调层收到受理回执后调用。拒收不会增加余额。','receive')
    ],[link('transfer','credit','转账记录 · 回执'),link('payer','pay','付款方 A')]),
  transfer:entity('转账记录','Transfer','class',
    '教学示例中的中间层。它把 A 的付款与 B 的收款关联到同一笔转账，并保存待退款或待核对状态。','transfer',[
      member('amount','金额','amount','本例为 30 元。','amount'),
      member('state','处理状态','state','确认拒收才允许退款。回执未知时保留待核对状态。','declined')
    ],[
      member('debit','付款登记','debit','付款成功后进入 pending，防止同一记录重复扣款。','pending'),
      member('credit','收款回执','credit','受理则入账，拒收则等待退款，未获回执则待核对。','credit'),
      member('compensate','退款补偿','compensate','仅 refund_pending 可退回 A。完成后改为 refunded，重复调用不会再入账。','refund')
    ],[link('payer','pay','付款方 A · 付款'),link('payee','receive','收款方 B · 收款')]),
  credentials:entity('账户更新资料','name, password','virtual',
    '为了阅读而把两个参数放在一起。源码直接传入 name 和 password，没有对应的 DTO 类或表。','credentials',[
      member('name','用户名','name','第一个形参。去掉首尾空白后不能为空。','name'),
      member('password','密码','password','第二个形参，示例只检查是否为空。回放不显示或保存密码内容。','password')
    ],[],[link('account','update','账户 · 更新资料')]),
  account:entity('账户','Account','class',
    '教学类。检查两个形参后交给保存适配器，示例仅验证是否调用。','account',[],[
      member('update','资料更新','update','分别接收用户名和密码，参数缺失时返回 false。','credentials'),
      member('save','资料保存','save','调用外部适配器。演示中没有持久化或真实身份系统。','save')
    ],[link('credentials','name','更新资料 · 用户名'),link('credentials','password','更新资料 · 密码')])
};

const flow = (id,label,detail,entity,field,code,...exits) => ({
  id,label,detail,entity,field,code,branches:exits.map(([when,to]) => ({when,to}))
});
const guard = (title,summary,entity,field,code) => ({title,summary,entity,field,code});
const step = (actor,label,detail,state,node,entity,field,code,risk = false) =>
  ({actor,label,detail,state,node,entity,field,code,risk});

function stockFlows(id) {
  const risk = id === 'risk', base = id === 'base', split = id === 'split';
  const outcomes = split || id === 'cas' ? [['有效','yes'],['无效或不足','no']] : [['足够','yes'],['不足','no']];
  if (split || id === 'cas') return [
    flow('read','预留余量','两个请求各需 1 件，共享同一计数器。','atomicStock','reserved','remaining',['读取','check']),
    flow('check',split ? '数量判断' : '比较并交换',split
      ? '数量必须为正的安全整数且不超过读到的预留余量。通过后暂停，扣减前不再检查。'
      : '数量必须为正的安全整数且不超过预留余量。仅当原值未变时才写入，冲突后用新值再判断。',
      'atomicStock',id,split ? 'splitCheck' : 'cas',...outcomes),
    flow('yes','扣减成功',split ? '不再校验当前余量，直接减 1 并返回 true。' : '交换成功，余量减 1，返回 true。',
      'atomicStock',id,split ? 'split' : 'casWin'),
    flow('no','拒绝扣减','非正整数或余量不足时返回 false，不写入。','atomicStock','qty',split ? 'splitReject' : 'casCheck')
  ];
  return [
    flow('read','库存读数','A、B 各请求 1 件。事务前先读取同一商品的可用库存。','stock','available',id+'Read',['提交','lock']),
    flow('lock','写入事务','BEGIN IMMEDIATE 取得写事务。两个请求号不同，各自需要库存决策。','stock','once','begin',['新请求','check']),
    flow('check',risk ? '旧值判断' : base ? '锁内重读' : '条件扣减',risk
      ? '沿用事务前读数，与请求量比较。另一个请求可能已经用掉这一件。'
      : base ? '在写事务内再查一次，再与请求量比较。其他写入须等待。'
      : '同一条 UPDATE 只在可用量足够时扣减。受影响行数为 1 才表示成功。',
      'stock',risk ? 'available' : base ? 'once' : 'take',risk ? 'riskCheck' : base ? 'baseCheck' : 'take',...outcomes),
    flow('yes','预占成功',risk ? '用旧读数减 1 写回。返回 true 后，凭证记为 reserved。'
      : '扣减一件并返回 true，凭证记为 reserved。','receipt','state',risk ? 'riskWrite' : base ? 'baseWrite' : 'changes'),
    flow('no','库存不足','不扣减。判断返回 false，凭证记为 rejected，订单为 out_of_stock。','receipt','state',
      risk ? 'riskCheck' : base ? 'baseReject' : 'changes')
  ];
}

const strategies = {
  risk:['旧值写回','若两个请求都读到 1，各自会写回 0。账面余额非负，却有两张成功凭证。',
    guard('写事务为何没挡住超卖？','判断用的是事务前的读数。若都读到 1，两个请求都会放行，非负约束无法防止重复占用。','stock','available','riskCheck')],
  fixed:['条件扣减','数据库在同一条语句里判断并扣减。先提交者成功，后提交者更新 0 行。',
    guard('库存条件与扣减同时生效','UPDATE 只命中 available ≥ qty 的行。后一个请求看到 0，返回 false，不再占用。','stock','take','take')],
  base:['事务内重读','先取得 SQLite 写事务，再重新读取当前余额并判断。',
    guard('重读覆盖旧值','BEGIN IMMEDIATE 串行化写入。重读、判断、写回和登记凭证都在事务内。','stock','once','baseCheck')],
  split:['分步原子操作','读数和减法都各自原子。两次判断都通过时，预留余量仍会变为 −1。',
    guard('两次原子操作之间仍有空隙','判断后另一个请求可以先扣减。Atomics.sub 不会检查旧判断是否还成立。','atomicStock','reserved','split')],
  cas:['比较并交换','先检查请求量，再用 CAS 保护扣减。发生冲突时按当前预留余量重新判断。',
    guard('为什么不会重复扣减？','只有计数器等于预期值时才能交换。旧值不匹配时重新检查，不足则返回 false。','atomicStock','reserved','cas')]
};

function stockRun({sequence, trace, failed}, id, flows) {
  const demo = id === 'split' || id === 'cas';
  const seen = {};
  const steps = trace.map(({ client, op, seen:value, status, accepted, balance, held }, i) => {
    const read = op === 'read', success = demo ? accepted : status === 'pending';
    const node = read ? 'read' : success ? 'yes' : 'no';
    const target = flows.find(f => f.id === node);
    const state = demo ? '预留 ' + balance + ' · 已扣 ' + held : '可用 ' + balance + ' · 已占 ' + held;
    const priorBalance = i ? trace[i-1].balance : balance;
    const collision = !read && seen[client] !== priorBalance;
    const overlap = read && i === 1;
    let label, detail, code = target.code, field = target.field, entity = target.entity;
    if (read) {
      seen[client] = value;
      label = '读到 ' + value + ' 件';
      detail = overlap ? '两个请求都读到最后 1 件。先提交者会改变余额，另一个请求手里的读数就过期了。'
        : '请求 ' + client + ' 需要 1 件，此时' + (demo ? '预留余量' : '可用库存') + '为 ' + value + ' 件。';
    } else if (failed && collision) {
      label = demo ? '余量变负' : '重复占用';
      detail = demo ? '另一个请求已扣完。先前判断仍放行，无条件减 1 后余量变为 −1。'
        : '旧读数仍为 1，再写回 0。只有 1 件库存，却已签发两张成功凭证。';
    } else if (!success) {
      label = collision ? '冲突后拒绝' : '余量不足';
      detail = collision
        ? '请求 ' + client + ' 读到 ' + seen[client] + ' 件，提交前只剩 ' + priorBalance + ' 件。扣减被拒绝，余量保持为 ' + balance + '。'
        : '余量只有 0 件，无法满足请求。返回 false，库存保持不变。';
      if (collision) ({entity,field,code} = strategies[id][2]);
    } else {
      label = demo ? '扣减 1 件' : '预占 1 件';
      detail = target.detail;
    }
    const risk = failed && (overlap || collision);
    return {...step(client,label,detail,state,node,entity,field,code,risk),balance,held,
      op,seen:seen[client],priorBalance,stale:collision};
  });
  const winner = trace.find(t => demo ? t.accepted : t.status === 'pending').client;
  const summary = failed ? demo ? '两次扣减，预留余量变为 −1。' : '库存仅 1 件，余额为 0，却有两张成功凭证。'
    : winner + ' 成功，' + (winner === 'A' ? 'B' : 'A') + ' 被拒绝。余量为 0。';
  // The second read opens the shared-snapshot window. It exists even when
  // a protected write successfully detects the change.
  const overlap = trace[1].op === 'read' ? {start:1,end:trace.length - 1} : null;
  return {id:sequence, label:sequence, summary, failed, steps, overlap};
}

// Each displayed predicate is a literal substring of the cited source line.
const predicates = {
  risk:['riskCheck','if (available < qty) return false'],
  fixed:['take','available >= ?'],
  base:['baseReject','if (current < qty) return false'],
  split:['allowed','qty > 0 && qty <= remaining'],
  cas:['allowed','qty > 0 && qty <= remaining']
};

function stockCase({revisions, models}) {
  const modes = Object.entries(strategies).map(([id,[name,summary,guard]]) => {
    const demo = id === 'split' || id === 'cas';
    const flows = stockFlows(id);
    const [predicateCode,predicate] = predicates[id];
    const check = flows.find(n => n.id === 'check');
    Object.assign(check, {predicateCode,predicate});
    if (demo) check.constraint = 'qty 必须为正的安全整数，且不能超过预留余量。';
    const effect = {risk:'按旧值写回',fixed:'条件更新一行',base:'按重读值写回',split:'无条件原子减',cas:'交换成功'}[id];
    Object.assign(flows.find(n => n.id === 'yes'), {result:demo ? 'true' : 'true · reserved',effect});
    Object.assign(flows.find(n => n.id === 'no'), {result:demo ? 'false' : 'false · rejected',effect:'库存不变'});
    const raw = demo ? atomicRuns(id) : orbitRuns(revisions[id], id);
    const runs = raw.map(r => stockRun(r,id,flows));
    const origin = demo ? '教学示例 · 有界推演' : 'Orbit Shop · SQLite 双连接实测';
    const mode = {id,name,summary,guard,flows,runs,origin,root:demo ? 'atomicStock' : 'stock',
      outcomeLabel:demo ? '超额扣减' : '超卖',scope:'初始 1 件，A、B 各要 1 件。每个请求先读后提交，共 6 种顺序。'};
    if (id === 'risk' || id === 'fixed') {
      const config = id === 'risk' ? 'Stale' : 'Atomic';
      const model = models[config];
      assert.equal(model.status, id === 'risk' ? 'fail' : 'pass');
      for (const file of ['Reservation.tla',config+'.cfg']) {
        assert.equal(sha(revisions[id].sources['spec/'+file]), model.inputs[file]);
      }
      mode.model = {config, name:'TLA+ · ' + config, code:'model', status:model.status,
        summary:id === 'risk' ? 'TLC 在两个请求、1 件库存的模型中找到超卖反例。'
          : 'TLC 检查了同一范围内的 ' + model.distinct + ' 个不同状态，未发现违反约束。'};
    }
    return mode;
  });
  return {title:'库存扣减',summary:'最后 1 件，A、B 各要 1 件。同一字母首次出现代表读取，再次出现代表提交。',origin:'双请求 · 有界交错',modes};
}

function paymentRun(id) {
  const a = new Wallet(100), b = new Wallet(0);
  const transfer = new Transfer(a,b,30);
  const balances = () => 'A ' + a.balance + ' · B ' + b.balance;
  const success = id === 'success', refund = id === 'compensate', unknown = id === 'unknown';
  const names = {pending:'待回执',settled:'已到账',refund_pending:'待退款',unknown:'待核对',refunded:'已退款'};
  const observe = (...args) => ({
    ...step(...args),
    payerBalance:a.balance, payeeBalance:transfer.state === 'unknown' ? null : b.balance,
    transferState:names[transfer.state]
  });
  assert.ok(transfer.debit());
  const steps = [
    observe('A','付款 30 元','A 已扣款。B 尚未确认，转账仍在处理中。',balances(),'debit','payer','pay','pay'),
    observe('中间层','等待回执','记录付款成功，等待 B 返回收款结果。','待回执','debit','transfer','debit','pending')
  ];
  const accepted = transfer.credit(unknown ? undefined : success ? 'accepted' : 'declined');
  assert.equal(accepted, success);
  if (unknown) {
    assert.equal(transfer.state, 'unknown');
    assert.equal(transfer.compensate(), false);
    steps.push(observe('B','回执超时','没有可靠回执，无法确定 B 是否已入账。','A 70 · B 未知',
      'credit','transfer','credit','unknown',true));
    steps.push(observe('中间层','保留待核对','本例停在 unknown。应先按原交易核对结果，不能重复付款或直接退款。',
      '待核对','hold','transfer','state','refund',true));
    return {id,label:'回执未知',summary:'A 已扣款，B 的实际到账结果未知，暂停退款。',failed:true,steps};
  }
  steps.push(observe('B', accepted ? '收款 30 元' : '明确拒收',accepted
    ? 'B 接受款项，入账 30 元。' : 'B 明确拒绝这笔款项。A 已扣款，B 未入账。',
    balances(),'credit','payee','receive',accepted ? 'receive' : 'declined',!accepted));
  steps.push(observe('中间层', accepted ? '转账完成' : '待退款记录',accepted
    ? '付款与收款均成功，本笔转账完成。' : 'B 的拒收回执已让转账进入待退款。若无回执，必须另行核对。',
    accepted ? '已到账' : '待退款',accepted ? 'success' : 'hold','transfer','state',accepted ? 'settled' : 'declined',!accepted));
  if (refund) {
    assert.ok(transfer.compensate());
    steps.push(observe('中间层','退回 30 元','原路退回 A，状态改为 refunded。同一记录不能再次退款。',
      balances(),'refund','transfer','compensate','refunded'));
  }
  const failed = !success && !refund;
  return {id, label:accepted ? '双方成功' : refund ? '补偿完成' : '待退款', failed, steps,
    summary:accepted ? 'B 已收款 30 元，转账完成。' : refund ? '已退回 A，B 未入账。' : 'A 已扣款，B 未收款，30 元待退。'};
}

function paymentCase() {
  const origin = '教学示例 · 无真实资金';
  const modes = ['failed','compensate','success','unknown'].map(id => {
    const refund = id === 'compensate', success = id === 'success', unknown = id === 'unknown';
    const flows = [
      flow('debit','付款方出账','A 付款成功，转账记录进入等待状态。','payer','pay','pay',['等待回执','credit']),
      flow('credit','收款回执','B 的回执决定这笔转账的后续状态。','payee','receive','credit',['受理','success'],[unknown ? '超时' : '拒收','hold']),
      flow('success','转账完成','B 已入账，转账标为 settled。','transfer','state','settled'),
      unknown ? flow('hold','待核对','无可靠回执时保留 unknown，等待核对，不自动退款。','transfer','state','unknown') :
        flow('hold','待退款','明确拒收后，记录待退款。没有回执时应先核对。','transfer','state','declined',...(refund ? [['补偿','refund']] : []))
    ];
    if (refund) flows.push(flow('refund','原路退款','仅待退款记录允许补偿一次。','transfer','compensate','refund'));
    const run = paymentRun(id);
    return {id,root:'transfer',scope:'同一次调用可分解为多个业务事件，付款与待回执、收款与状态记录分别来自同一次调用。',name:unknown ? '回执未知' : success ? '收款成功' : refund ? '退款补偿' : '收款失败',
      summary:run.summary, origin, flows, runs:[run],
      guard:unknown ? guard('超时为何不能直接退款？','没有回执不等于拒收。B 可能已经到账，需核对原交易后再决定。','transfer','state','unknown')
        : refund ? guard('如何避免重复退款？','单条记录只允许从待退款变为已退款。真实跨服务仍需持久化与幂等机制。','transfer','compensate','refund')
        : success ? guard('何时才算完成？','B 明确受理并入账，转账记录才会标为已完成。','transfer','credit','settled')
        : guard('为什么需要中间层？','付款与收款是两次操作。拒收需要退款，回执未知时应先核对。','transfer','state','declined')};
  });
  return {title:'支付与收款',summary:'A 向 B 转账 30 元。按业务事件分开展示同一次调用中的余额和状态。',origin,modes};
}

function accountCase() {
  const origin = '教学示例 · 虚拟实体';
  const flows = [
    flow('input','账户更新资料','调用方直接传入两个参数。','credentials','name','credentials',['独立形参','validate']),
    flow('validate','参数检查','逐项检查用户名和密码。','account','update','name',['完整','save'],['缺失','reject']),
    flow('save','保存请求','两个参数分别传给保存适配器。','account','save','save'),
    flow('reject','拒绝更新','参数缺失时返回 false，不调用保存。','credentials','password','password')
  ];
  const runs = ['valid','missing'].map(id => {
    let saved = false;
    const account = new Account(() => (saved = true));
    const ok = account.update('sample', id === 'valid' ? 'placeholder' : '');
    assert.ok(ok === saved && ok === (id === 'valid'));
    const summary = ok ? '两个参数通过检查，已调用保存适配器。' : '密码为空，返回 false，没有调用保存。';
    return {id,label:ok ? '参数完整' : '缺少密码',summary,failed:!ok,steps:[
      step('用户','提交资料','调用 update(name, password)，这里把两个参数作为一组展示。','两个独立参数','input','credentials','name','credentials'),
      step('账户','检查密码','用户名通过后才检查密码参数。',ok ? '已提供' : '缺失','validate','credentials','password','password',!ok),
      step('账户',ok ? '调用保存' : '拒绝更新',summary,ok ? '已调用' : '返回 false',ok ? 'save' : 'reject','account',
        ok ? 'save' : 'update',ok ? 'save' : 'password',!ok)
    ]};
  });
  return {title:'账户资料',summary:'用户名和密码直接作为参数传入。阅读时把它们归成一份资料。',origin,
    modes:[{id:'update',root:'credentials',name:'资料更新',summary:'虚拟实体仅用于阅读，源码保留两个独立形参。',origin,
      flows,runs,guard:guard('为什么是虚拟实体？','这里没有 DTO 类或表。点击字段可查看对应形参和检查位置。','credentials','name','credentials')}]};
}

export function buildLens(data,snapshot,supplement) {
  const virtual = snapshot && supplement ? buildVirtual(data,snapshot,supplement) : {};
  return validateLens({
    entities, virtual, evidence:citations(data.revisions),
    cases:{stock:stockCase(data),payment:paymentCase(),account:accountCase()}
  });
}
