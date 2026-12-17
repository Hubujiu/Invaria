// Reading aids over pinned AST results. Labels, field selection, related
// entities and business routes are curated. A call is not a runtime trace.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { sha } from '../lib/repository.mjs';

const read = path => readFileSync(new URL('../' + path,import.meta.url),'utf8').replaceAll('\r\n','\n');
const grouped = {
  allocate:{
    title:'库存分配请求', summary:'订单行、国家、渠道和预留条件共同决定本次分配。',
    routes:[['checkout','allocate'],['draft','draftAllocate']],
    fields:['order_lines_info','country_code','channel','check_reservations','checkout_lines']
  },
  preorder:{
    title:'预购分配请求', summary:'按订单行和销售渠道检查预购额度，预留条件由调用方传入。',
    routes:[['checkout','allocate','preorderAllocate'],['draft','draftAllocate']],
    fields:['order_lines_info','channel_slug','check_reservations','checkout_lines']
  },
  fulfill:{
    title:'履约扣减请求', summary:'订单行描述要扣减的商品。是否允许超出库存由单独的参数决定。',
    routes:[['fulfill','package']], fields:['order_lines_info','allow_stock_to_be_exceeded']
  }
};
const descriptions = {
  order_lines_info:['订单行信息','本次交给仓储服务处理的订单行信息集合。','OrderLine','quantity'],
  country_code:['国家代码','非自提路径可按国家筛选仓库。自提时另按渠道与自提条件查询。'],
  channel:['销售渠道','传入渠道对象，用于筛选本次分配可用的库存。','Channel','slug'],
  channel_slug:['渠道标识','按渠道标识查找预购配置。','Channel','slug'],
  check_reservations:['检查预留','决定计算可用量时是否考虑已有预留。'],
  checkout_lines:['当前结算行','检查预留时，用来排除当前结算行自己的预留。','CheckoutLine','id'],
  allow_stock_to_be_exceeded:['允许超量扣减','设为 True 时，实物库存可能低于零。','Stock','quantity']
};
const titles = {
  _create_order:'提交订单 · 支付对象',
  _handle_allocations_of_order_lines:'提交订单 · 交易记录',
  'DraftOrderComplete.perform_mutation':'草稿转订单',
  increase_allocations:'增加分配 · 同模块',
  approve_fulfillment:'履约审批',
  fulfill_order_lines:'履约订单行',
  _create_fulfillment_lines:'创建履约明细'
};

export function buildVirtual(data,snapshot,supplement,record = JSON.parse(read('vendor/saleor-virtual.json'))) {
  const { behavior, orm } = supplement;
  for (const version of [record.pin,behavior.pin,orm.pin,data.project.pin]) {
    assert.equal(version,snapshot.rev,'Stale virtual entity snapshot');
  }
  assert.equal(record.builder,sha(read('scripts/index-virtual.py')),'Rebuild virtual parameter index');
  const lines = file => {
    const source = supplement.code[file] ?? snapshot.code[file];
    assert.equal(sha(source),behavior.covered[file],'Virtual parameter source drift: ' + file);
    return source.split('\n');
  };
  const result = {};
  for (const [id,group] of Object.entries(grouped)) {
    const {fields,calls,symbol} = record.groups[id];
    const method = behavior.operations[id];
    const operation = data.stockOperations[id];
    assert.equal(operation.kind,'service');
    assert.ok(symbol === method.symbol && !method.owner && method.name === operation.name);
    const source = lines(method.file);
    assert.ok(source[method.line - 1].includes('def ' + method.name + '('));
    assert.deepEqual(fields.map(f => f.id),group.fields);
    const params = fields.map(f => {
      const declaration = f.id + ': ' + f.type + (Object.hasOwn(f,'default') ? ' = ' + f.default : '');
      assert.ok(method.arguments.includes(f.id) && f.line > method.line && f.line < method.end);
      assert.equal(source[f.line - 1].trim(),declaration + ',','Stale formal parameter ' + f.id);
      assert.ok(f.uses.length && f.uses.every(n => n > f.line && n <= method.end && source[n - 1].includes(f.id)),
        'Stale parameter read: ' + f.id);
      const [name,summary,entity,field] = descriptions[f.id];
      if (entity) assert.ok(orm.entities[entity].fields.some(v => v.name === field));
      return {...f,name,summary,...(entity ? {entity,field} : {})};
    });
    const imported = behavior.callers[id];
    const expected = imported.map(c => [c.file,c.line]);
    if (id === 'allocate') expected.push([method.file,558]);
    assert.deepEqual(calls.map(c => [c.file,c.line]),expected);
    const sites = calls.map((c,i) => {
      const caller = imported[i]?.label ?? c.local;
      const code = lines(c.file);
      if (i >= imported.length) {
        assert.ok(c.local === 'increase_allocations' && c.ownerLine < c.line &&
          code[c.ownerLine - 1] === 'def increase_allocations(');
      } else assert.ok(!c.local);
      const head = code[c.line - 1];
      assert.ok(titles[caller] && head.trim() === method.name + '(');
      const close = head.match(/^\s*/)[0] + ')';
      const last = code.indexOf(close,c.line) + 1;
      assert.ok(last > c.line);
      assert.deepEqual(Object.keys(c.bindings),group.fields);
      for (const f of params) {
        const binding = c.bindings[f.id];
        if (binding.kind === 'default') {
          assert.ok(Object.hasOwn(f,'default') && !code.slice(c.line,last - 1).some(s => s.trim().startsWith(f.id + '=')));
          continue;
        }
        assert.ok(['keyword','positional'].includes(binding.kind));
        assert.ok(binding.line > c.line && binding.end >= binding.line && binding.end < last);
        const actual = code.slice(binding.line - 1,binding.end).join('\n').trim();
        const prefix = binding.kind === 'keyword' ? f.id + '=' : '';
        assert.equal(actual,prefix + binding.text + ',', 'Stale argument ' + f.id);
        if (!prefix) assert.equal(binding.line,c.line + 1 + method.arguments.indexOf(f.id));
      }
      return {...c,caller,title:titles[caller]};
    });
    const routes = group.routes.map(([chain,step,branch]) => {
      const graph = data.businessFlows[chain];
      assert.ok(graph.nodes.some(n => n.id === (branch || step) && n.step === step));
      return {chain,step,title:graph.title,...(branch ? {branch} : {})};
    });
    result[id] = {
      id, title:group.title, summary:group.summary, kind:'virtual', file:method.file, line:method.line,
      symbol, name:method.name, total:method.arguments.length, fields:params, calls:sites,
      entity:operation.entity, routes
    };
  }
  return result;
}
