// Rebuild reading-study materials independently of the live reader and Skill.
// All outputs go to stdout. This script never edits previously issued packets.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { atlasRefs, atlasRoot, readDocument } from '../lib/atlas.mjs';
import { measure, taskGraphs } from './atlas-evaluation.mjs';

// The prompt, assumptions and neutral business title are fixed. Suppress
// worked examples that would repeat the supplied amounts or quote output.
const prompts={
  scau:[
    '余额分别为 2449 分和 2450 分时，预计到期日各是哪一天？为什么？',
    '校园网服务正常，学校未给出到期日，每期固定 31 天，资费 2450 分，无月费。当前周期有效，末日为 2026-12-01，金额字段按整数分存储。',
    '套餐到期日'],
  'scau-logs':[
    '记录页斜杠两边分别会显示多少条？右边统计的是哪些记录？',
    '本地共读取 900 条记录，其中 700 条符合筛选，列表实际展示 500 条。查询成功，跨语言回调已正确装配，界面收到的就是本次结果。',
    '记录页的数量'],
  'scau-reconnect':[
    '第一次定时检查未绑定校园网账号，稍后补绑。系统会在当天补做这次重连吗？为什么？',
    '定时器已启用。当天首次满足预约触发条件时不在加载中。补绑后仍在同一天、同一进程，时钟正常，再次检查时允许连接。排除开机自动登录和手动操作。',
    '定时重连'],
  pi:[
    '第一项工具被拦截并要求终止，第二项执行成功且未要求终止。这批工具处理完，还会发起一次模型请求吗？为什么？',
    '使用并行工具模式。该批只有这两条最终回执，未截断，无追加消息、干预、取消或异常。只判断是否发起请求。',
    '工具批次与后续对话'],
  harness:[
    '一条开头的系统消息后只有一条用户提问，输入 /compact。命令会怎样回应？会生成摘要吗？为什么？',
    '会话使用 Basic 后端，当前空闲。消息顺序稳定，词元计量结果与两条消息一致且非负。没有取消或失败。',
    '手动压缩上下文'],
  deepseek:[
    '第一行先生成结束符。下一步会跳过这行计算吗？这一行结束符之后的词元会显示吗？为什么？',
    '文件模式下，同批只有两行，都已经读完提问。第二行尚未结束，仍有生成空间。只考虑正常执行的参考生成脚本。',
    '批量生成的结束条件'],
  redis:[
    'GET 读取集合键时会收到什么？MGET 读取同一个键时，当前项和后续项会怎样？',
    '在普通主库读取一个存在且未过期的集合键。参数和权限有效。MGET 在它之后还有其他正常字符串键。',
    '单键和多键读取'],
  mysql:[
    '分页迭代器何时跳过前几行？在跳行途中，正常读到末尾和读取失败分别会怎样？',
    '普通 SELECT 使用分页迭代器，偏移量大于零。下游初始化成功，未取消。只比较跳行过程中分页层传回的信号，不分析后续计数或磁盘读取。',
    '分页读取'],
  cover:[
    'AVIF 已收到估时。主线程接下来先执行取消回调，整图成功消息即使随后到达，会提示什么、还会下载吗？哪段实现决定谁生效？',
    '一次 AVIF 导出，界面格式名为 AVIF。页面仍在，取消回调确实触发，未出现其他错误、卸载或通知覆盖。只判断应用给出的提示和下载请求。',
    'AVIF 导出'],
  java:[
    '同一个 A.java，格式化前后文本不同。--dry-run 输出什么，会改文件吗？加 --set-exit-if-changed 后，Main.formatFiles 的返回值怎样变？',
    '合法选项均在文件名前且正确传入该方法。只有这一个文件，读取、格式化、输出和任务收尾均正常，不考虑其他选项。',
    '文件格式检查']
};
const edits={
  scau:{
    '余额可续期数':'资费按整期计算，余额不够一整期的部分不折算成天。',
    '预计到期':'正常的固定天数套餐按本期结束日加上可续各期的天数来显示预计日期，学校的到期字段仍为空。'
  },
  'scau-logs':{
    '只展示前 500 条':'记录页显示「可见条数 / 命中条数」。未展示的命中项仍可通过缩小条件或调整排序找到。'
  },
  'scau-reconnect':{
    '今天不再补做':'本次预约已被记为处理过。'
  },
  pi:{'整批结束条件':'只有每一项都明确要求结束，整批才停。'},
  redis:{
    '值的类型':'判断每个有效键是否存储字符串，空字符串也算字符串。',
    'GET 类型错误':'读取非字符串时，客户端收到类型错误。',
    'MGET 单项为空':'非字符串项仍占据原来的位置，本次读取继续处理后面的键。'
  },
  java:{
    '列出路径 · 返回 0':'标准输出为文件路径和一个换行。只报告需要调整的文件，检查仍正常通过。',
    '列出路径 · 返回 1':'同样输出文件路径和换行。非零退出码可让自动检查发现格式差异。这次没有产生格式化错误。'
  }
};
const neutralPurpose={
  'scau-logs':'记录页先找出符合条件的日志，再按排序保留前 500 条。',
  cover:'封面支持多种导出格式。AVIF 会报告小图测速和整图编码的进度。',
  java:'命令行工具可检查指定的 Java 文件，并为自动化检查提供退出码。'
};

const docs=join(atlasRoot,'docs/atlas');
const json=data=>JSON.stringify(data,null,2)+'\n';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

// Keep the search space, graph text and the issued excerpts. Unselected source
// text and private reviewer comments are not inputs to any answerer.
export function structure(graphs, cases) {
  return graphs.map(g=>{
    const issued=new Set(cases[g.id].paths.flat());
    const record=({id,file,start,end,symbol,deps,lines})=>({
      id,file,start,end,symbol,deps:deps?.filter(d=>d.to).map(({to})=>({to})),
      lines:issued.has(id)?lines:undefined
    });
    const {id,name,title,repo,pin,files,purpose,focus}=g;
    return {id,name,title,repo,pin,files,purpose,focus,
      nodes:g.nodes.map(({id,label,summary,terminal,refs})=>({id,label,summary,terminal,refs:refs.map(record)})),
      edges:g.edges.map(({id,from,to,when,kind})=>({id,from,to,when,kind})),
      scenarios:g.scenarios.map(({label,walk})=>({label,walk})),context:g.context.map(record)
    };
  });
}

function inLines(s,line) {
  return s.split(',').some(v=>{
    const [a,b=a]=v.split('-').map(Number);
    return a<=line && line<=b;
  });
}

export function packets(graphs,cases,round) {
  const graph=[],code=[],key=[],measurements=[];
  const order=Object.keys(prompts).slice(0,round===1?8:10);
  assert.deepEqual(graphs.map(g=>g.id),order,'Unexpected task order');
  for(const g of graphs) {
    const [question,assumptions,title]=prompts[g.id];
    const q=cases[g.id];
    const refs=new Map(atlasRefs(g).map(r=>[r.id,r]));
    const ids=[...new Set(q.paths.flat())];
    const ranges=new Map(q.required.map(r=>[r.ref,r.lines]));
    const snippet=(id,short)=>{
      const r=refs.get(id);
      assert.equal(r.end-r.start+1,r.lines.length);
      const lines=r.lines.flatMap((s,i)=>{
        const n=i+r.start;
        return !short || inLines(ranges.get(id),n)?[n+': '+s]:[];
      });
      return {file:r.file,symbol:r.symbol,lines};
    };
    code.push({question,assumptions,snippets:ids.map(id=>snippet(id,false))});
    key.push({question,assumptions,snippets:q.required.map(r=>snippet(r.ref,true))});
    const label=id=>g.nodes.find(n=>n.id===id).label;
    const purpose=neutralPurpose[g.id]??g.purpose;
    const nodes=g.nodes.map(n=>({label:n.label,summary:edits[g.id]?.[n.label]??n.summary}));
    const edges=g.edges.map(e=>({from:label(e.from),when:e.when,to:label(e.to)}));
    const scenarios=g.scenarios.map(s=>({
      label:g.id==='scau-logs'&&s.label==='命中 700 条'?'命中数超出名额':s.label,
      walk:s.walk.map(label)
    }));
    graph.push({question,assumptions,title,purpose,nodes,edges,scenarios});
    measurements.push(measure(g,q));
    for(const arr of [graph,code,key]){
      const text=json(arr.at(-1));
      assert(!text.includes(q.answer));
      assert(!/"(answer|why|omit|signal|match|pin|repo|metric|refs|deps|path|unit|details)":/.test(text));
    }
  }
  assert(!/"(file|symbol|lines|snippets)":/.test(json(graph)));
  for(const group of [code,key])assert(!/"(nodes|edges|scenarios|title|purpose|label|summary)":/.test(json(group)));
  if(round===3) {
    const first=key.map(({question,assumptions,snippets},i)=>{
      const q=cases[graphs[i].id];
      const selected=q.first.map(id=>snippets[q.required.findIndex(r=>r.ref===id)]);
      return {question,assumptions,snippets:selected};
    });
    return {first,measurements};
  }
  return {graph,code,...(round===1?{}:{key}),measurements};
}

// The archive contains the exact historical graph structure. It stays valid
// when today's excerpts, wording or reading order change.
export function checkArchive(round) {
  const dir=join(docs,'round-'+round);
  const sums=readFileSync(join(dir,'SHA256SUMS'),'utf8').trim().split('\n');
  const files=readdirSync(dir).filter(f=>f!=='SHA256SUMS').sort();
  assert.deepEqual(sums,files.map(f=>sha(readFileSync(join(dir,f)))+'  '+f),'Archive checksum mismatch');
  const graphs=readDocument(join(dir,'structure.json'));
  const cases=readDocument(join(dir,'questions.json'));
  const data=packets(graphs,cases,round);
  for(const [kind,body] of Object.entries(data)) {
    assert.equal(sha(json(body)),sha(readFileSync(join(dir,kind+'.json'))),'Packet drift: '+kind);
  }
  return data;
}

function cli(args) {
  if(args.length===1&&args[0]==='--check'){
    for(const f of readdirSync(docs).filter(f=>/^round-[123]$/.test(f)).sort()){
      const {code,graph,key,first}=checkArchive(Number(f.at(-1)));
      console.log(f,(code??first).length,'tasks');
      for(const [k,g] of Object.entries({code,graph,key,first})) if(g) console.log(sha(json(g))+'  '+k+'.json');
    }
    return;
  }
  const [mode,source,format]=args;
  assert(mode==='--render'&&args.length===3&&['1','2','3','current'].includes(source),
    'Usage: node scripts/atlas-probes.mjs --check | --render 1|2|3|current code|graph|key|first|measurements|structure');
  if(source==='current') {
    const cases=readDocument(join(docs,'questions.json'));
    const graphs=taskGraphs(cases,new Set(Object.keys(prompts)));
    if(format==='structure')return process.stdout.write(JSON.stringify(structure(graphs,cases))+'\n');
    const data=packets(graphs,cases,format==='first'?3:2);
    assert(Object.hasOwn(data,format),'Unknown format');
    return process.stdout.write(json(data[format]));
  }
  const data=checkArchive(Number(source));
  assert(Object.hasOwn(data,format),'No such packet');
  process.stdout.write(json(data[format]));
}
if(import.meta.main) {
  try{cli(process.argv.slice(2));}
  catch(error){console.error('Atlas probes:',error.message);process.exitCode=1;}
}
