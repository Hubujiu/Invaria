// No application imports, API calls, JAR, Git or database handles are needed here.
import { inspectMapping, sourceTexts } from './static.mjs';
import { parseGraph } from './graph.mjs';
import { linkEffects } from './effects.mjs';
import { checks, jarSha, modes, read, requireFact as check, specInput } from './inputs.mjs';

const common = '同一事件循环，共享 memoryStock 的普通 Map。once 立即调用 decide，内部无异步或重入。onRead 可独立暂停两个请求。';
const atom = '同一 ReservedStock 实例上的两个生成器，yield 后按选定顺序恢复。只分析这个共享整数，其他执行者不写入。';
const labels = {
  risk: {
    title:'旧值写回', compare:'fixed',
    reason:'两个请求都读到 1，随后各自写回 0。余额没有变负，却放行了两次。',
    boundary:common, scope:'检查与写入虽然连续，判断却沿用了 await 之前的旧读数。'
  },
  fixed: {
    title:'条件扣减', compare:'risk',
    reason:'提交时再查余量。第一个请求用完额度，第二个请求看到 0 并拒绝。',
    boundary:common, scope:'take 的检查和写回在同一同步调用内完成。多进程、网络存储或重入调用不享有这个前提。'
  },
  base: {
    title:'同步重读', compare:'risk',
    reason:'恢复执行后，决策回调重新取值。判断和写回共同使用新读数。',
    boundary:common, scope:'当前回调在重读与写入之间不会让出执行机会。把重读移到 await 之前会改变结论。'
  },
  split: {
    title:'分步原子减', compare:'cas',
    reason:'读、减分别是原子操作。两个请求在暂停前都通过检查，再各减 1，余量变为 −1。',
    boundary:atom, scope:'实际代码在 yield 前保存 allowed。因 canDebit 是纯函数且 qty 恒定，模型把它等价写成对 seen 的判断。恢复时不重读。'
  },
  cas: {
    title:'比较并交换', compare:'split',
    reason:'只有实际值等于预期值才写入。冲突后按返回的实际值重查，余量不足就拒绝。',
    boundary:atom, scope:'成功的 compareExchange 是扣减生效点。失败只更新预期值。后续循环检查仍在同一次恢复内，不新增调度点。'
  }
};

const claims = {
  NoOversell:{label:'成功次数 ≤ 1', explanation:'初始只有一个名额。两个请求各要一个，最多成功一次。'},
  NonNegative:{label:'剩余量 ≥ 0', explanation:'余量变负说明出现透支。仅凭非负，无法排除两人都拿到同一份额度。'},
  Conservation:{label:'剩余量 + 成功次数 = 1', explanation:'每次成功都应消耗一个名额。即使总量守恒，仍要核对是否超额。'},
  NoStuck:{label:'未结束就有下一步', explanation:'允许两个请求都结束的终态。未结束时，至少有一个动作可以执行。'}
};

function ranges(spec) {
  const lines = spec.split('\n');
  const starts = lines.flatMap((line,i) => {
    const name = line.match(/^([A-Z]\w*)(?:\(c\))? ==/);
    return name ? [{ name:name[1], i }] : [];
  });
  const result = {};
  for (let j = 0; j < starts.length; j++) {
    const { name,i } = starts[j];
    let end = (starts[j+1]?.i ?? lines.length) - 1;
    while (end > i && (!lines[end] || lines[end].startsWith('==='))) end--;
    result[name] = [i+1, end+1];
  }
  return result;
}

export function buildFormal() {
  const evidence = JSON.parse(read('evidence/tlc.json'));
  check(evidence.jarSha === jarSha, 'TLC tool digest mismatch');
  const sources = sourceTexts();
  const spec = specInput('risk').spec;
  const lines = ranges(spec);
  const policies = {};
  for (const key of modes) {
    const record = evidence.results[key];
    const graph = parseGraph(key, record);
    const mapping = inspectMapping(key, sources);
    if (mapping.status === 'pinned') {
      for (const action of ['Init', ...new Set(graph.edges.map(edge => edge.action))]) {
        check(lines[action] && mapping.actions[action]?.every(id => mapping.refs[id]), 'unlinked ' + action);
      }
      Object.assign(mapping, linkEffects(mapping,graph));
    }
    const { config, configs } = specInput(key);
    const counterexamples = graph.runs.filter(run => run.failed.length).length;
    policies[key] = { ...labels[key], key, ...graph, mapping, counterexamples,
      config, configs, inputs:record.inputs, dot:record.dot };
  }
  for (const name of checks) check(lines[name] && claims[name], 'missing invariant');
  return { policies, claims, spec, lines, jarSha, version:'TLA+ Tools 1.7.4 · TLC 2.19' };
}
