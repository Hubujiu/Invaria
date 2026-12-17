// Independent audit of hand-selected reading tasks. No target project is run.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atlasFiles, atlasRefs, atlasRoot, extractAtlas, hydrateAtlas, readDocument } from '../lib/atlas.mjs';

const demand = (ok, why) => { if (!ok) throw new Error(why); };
const text = value => typeof value==='string' && value.trim()!=='';
const interval = (s, lo, hi) => {
  const m = /^(\d+)(?:-(\d+))?$/.exec(s);
  demand(m, 'Expected one line number or one closed interval: '+s);
  const a=Number(m[1]), b=Number(m[2]??a);
  demand(a>=lo && b>=a && b<=hi, 'Range '+s+' outside '+lo+'-'+hi);
  return [a,b];
};
const keys = (file,a,b) => Array.from({length:b-a+1}, (_,i)=>file+':'+(a+i));
const range = (r) => keys(r.file,r.start,r.end);

// Use interval union for potentially long declaration baselines.
function sizeOfUnits(items) {
  let count=0;
  for (const file of new Set(items.map(x=>x.file))) {
    let last=0;
    for (const {unit:[a,b]} of items.filter(x=>x.file===file).sort((x,y)=>x.unit[0]-y.unit[0])) {
      count+=Math.max(0,b-Math.max(last,a-1));
      last=Math.max(last,b);
    }
  }
  return count;
}

// Exact search on this small, published set of excerpts. A chosen excerpt
// has to be reachable from a node using only other chosen excerpts. A bridge
// that contains no requested line still costs its full visible range.
export function shortestCover(refs, roots, needed, proposed, stateLimit=10000) {
  demand(refs.length<=128 && needed.size<=128 && Number.isInteger(stateLimit) && stateLimit>0 && stateLimit<=10000 &&
    refs.every(r=>r.end-r.start<18 && r.end>=r.start && (r.deps?.length??0)<=256),
    'Split the task before exact search (max 128 excerpts, 128 key lines, 18 lines per excerpt)');

  const byId=new Map(refs.map(r=>[r.id,r]));
  const contents=new Map(refs.map(r=>[r.id,range(r)]));
  const candidates=new Map([...needed].map(k=>[k,[]]));
  const preds=new Map(refs.map(r=>[r.id,new Set()]));
  for (const r of refs) {
    for (const k of contents.get(r.id)) candidates.get(k)?.push(r.id);
    for (const d of r.deps??[]) if (d.to) preds.get(d.to).add(r.id);
  }
  function reachable(chosen) {
    const seen=new Set([...chosen].filter(r=>roots.has(r)));
    for (const id of seen) {
      for (const d of byId.get(id).deps??[]) if (chosen.has(d.to)) seen.add(d.to);
    }
    return seen;
  }
  const visited=new Set();
  let best=null;
  function search(chosen,lines) {
    const key=[...chosen].sort().join(',');
    if (visited.has(key)) return;
    demand(visited.size < stateLimit, 'Search limit reached. Split this question before claiming a minimum.');
    visited.add(key);
    const missing=[...needed].filter(k=>!lines.has(k));
    if (best && (lines.size+missing.length>best.lines ||
        (lines.size+missing.length===best.lines && chosen.size>=best.refs.length))) return;
    let expand;
    if (missing.length) {
      // Every feasible extension must contain a provider of this line.
      const rare=missing.map(k=>candidates.get(k)).sort((a,b)=>a.length-b.length)[0];
      expand=new Set(rare);
    } else {
      const connected=reachable(chosen);
      if (connected.size===chosen.size) {
        best={lines:lines.size,refs:[...connected]};
        return;
      }
      // Walk back through a disconnected selected component. Every feasible
      // route to it needs at least one unselected predecessor on its boundary.
      const ancestors=new Set([[...chosen].find(id=>!connected.has(id))]);
      expand=new Set();
      for (const id of ancestors) {
        for (const src of preds.get(id)) {
          if (chosen.has(src)) ancestors.add(src);
          else expand.add(src);
        }
      }
    }
    for (const id of expand) {
      search(new Set([...chosen,id]),new Set([...lines,...contents.get(id)]));
    }
  }
  if (proposed) search(new Set(proposed),new Set([...proposed].flatMap(id=>contents.get(id))));
  search(new Set(),new Set());
  demand(best,'Required lines lack a path from the graph');
  return best;
}

export function diagramCoverage(g) {
  const counts=new Map(g.nodes.map(n=>[n.id,0]));
  const ends=g.nodes.filter(n=>n.terminal).map(n=>n.id);
  const visited=new Set(), finished=new Set();
  for (const e of g.edges) counts.set(e.from,counts.get(e.from)+1);
  for (const {walk} of g.scenarios) {
    finished.add(walk.at(-1));
    for (let i=1;i<walk.length;i++) visited.add(walk[i-1]+'>'+walk[i]);
  }
  const stat=(all,missing)=>({covered:all.length-missing.length,total:all.length,missing});
  const covered=edges=>stat(edges,edges.filter(e=>!visited.has(e.from+'>'+e.to)).map(e=>e.id));
  return {
    edges:covered(g.edges),
    branches:covered(g.edges.filter(e=>counts.get(e.from)>1)),
    outcomes:stat(ends,ends.filter(id=>!finished.has(id))),
    loops:covered(g.edges.filter(e=>e.kind==='loop')),
  };
}

export function measure(g,q) {
  demand(q && q.pin===g.pin && text(q.question) && text(q.answer),'Expected a question for '+g.id+'@'+g.pin);
  const refs=atlasRefs(g), index=new Map(refs.map(r=>[r.id,r]));
  demand(refs.length<=128 && refs.every(r=>r.end-r.start<18),'Split the task before exact search');
  const owners=new Map(g.nodes.flatMap(n=>n.refs.map(r=>[r.id,n.id])));
  const opened=new Set(), requested=new Set(), shown=new Set(), roots=new Set();
  demand(q.paths?.length>0 && q.required?.length>0,'No evidence on '+g.id);
  for (const path of q.paths) {
    demand(Array.isArray(path)&&owners.has(path[0]),'Path needs a visible node reference: '+path);
    roots.add(path[0]);
    demand(path.length===new Set(path).size,'Unnecessary cycle on '+path);
    for (const [i,id] of path.entries()) {
      const ref=index.get(id);
      demand(ref && (!i || index.get(path[i-1]).deps?.some(d=>d.to===id)), 'Broken hop to '+id+' on '+g.id);
      opened.add(id);
      for(const k of range(ref)) shown.add(k);
    }
  }
  const marked=new Set();
  const initial=new Set(q.first??[]),initialLines=new Set();
  if(q.first!==undefined) demand(Array.isArray(q.first)&&initial.size>0&&initial.size===q.first.length,
    'Expected distinct first references on '+g.id);
  const details=q.required.map(({ref:id,lines,unit,omit})=>{
    const r=index.get(id);
    demand(r && opened.has(id) && !marked.has(id) && text(omit),'Missing or duplicate reason on '+g.id+'#'+id);
    marked.add(id);
    const spans=lines.split(',').map(s=>interval(s,r.start,r.end));
    const whole=interval(unit,1,g.files[r.file].lines);
    for (const [a,b] of spans) {
      demand(whole[0]<=a && b<=whole[1],'Key line outside declaration at '+id);
      for(const k of keys(r.file,a,b)) {
        requested.add(k);
        if(initial.has(id)) initialLines.add(k);
      }
    }
    return {id,file:r.file,symbol:r.symbol,lines,shown:[r.start,r.end],unit:whole,omit};
  });
  demand([...initial].every(id=>marked.has(id)),'First references must be required on '+g.id);
  // The reader offers forward links and a reverse-lookup panel. Both expose
  // the full neighboring excerpt, independent of our recommended reading path.
  const adjacency=new Map(refs.map(r=>[r.id,new Set()]));
  for(const r of refs) for(const d of r.deps??[]) if(d.to) {
    adjacency.get(r.id).add(d.to);
    adjacency.get(d.to).add(r.id);
  }
  const browsable=refs.map(r=>({...r,deps:[...adjacency.get(r.id)].map(to=>({to}))}));
  const minimum=shortestCover(browsable,new Set(owners.keys()),requested,opened);
  return {
    id:g.id,name:g.name,title:g.title,repo:g.repo,pin:g.pin,
    question:q.question,answer:q.answer,note:q.note,coverage:diagramCoverage(g),
    nodes:g.nodes.length,scenarios:g.scenarios.length,
    paths:q.paths,from:[...roots].map(id=>({node:owners.get(id),id})),focus:g.focus,
    ...(q.first?{first:q.first,firstLines:initialLines.size}:{}),
    necessary:requested.size,visible:shown.size,minimum,
    units:sizeOfUnits(details),
    files:[...new Set(details.map(x=>x.file))].reduce((sum,f)=>sum+g.files[f].lines,0),
    depth:Math.max(...q.paths.map(p=>p.length))-1,opens:opened.size,
    bridges:[...opened].filter(id=>!marked.has(id)),details
  };
}

const asRange=([a,b])=>a===b?String(a):a+'–'+b;
const ratio=v=>v.covered+'/'+v.total;
const source=(r,x)=>'https://github.com/'+r.repo+'/blob/'+r.pin+'/'+x.file.split('/').map(encodeURIComponent).join('/')+'#L'+x.unit[0]+'-L'+x.unit[1];
export function markdown(rows,brief=false) {
  const total=fn=>rows.reduce((sum,r)=>sum+fn(r),0);
  const out=[
    '# 多仓图谱与源码阅读核查',
    '',
    '[设计评阅与独立读题](evaluation.md) · [问题清单](questions.json)',
    '',
    '本次复核 '+new Set(rows.map(r=>r.repo)).size+' 个仓库的 '+rows.length+' 张功能图，共 '+total(r=>r.nodes)+' 个节点、'+total(r=>r.scenarios)+' 条说明路径。按题分别去重后，打开「关键代码」首先看到 '+total(r=>r.firstLines??r.necessary)+' 行，全部判定行共 '+total(r=>r.necessary)+' 行，展开推荐的 '+total(r=>r.opens)+' 段上下文共 '+total(r=>r.visible)+' 行，对应完整声明和定义共 '+total(r=>r.units)+' 行。',
    '',
    '| 图 | 已走边 | 分支出口 | 终点 | 首层行 | 判定行 | 展开行 | 最少行 | 定义行 | 文件行 | 打开片段 | 最深跳数 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
  ];
  for (const r of rows) {
    const c=r.coverage;
    out.push('| '+[r.id,ratio(c.edges),ratio(c.branches),ratio(c.outcomes),r.firstLines??r.necessary,r.necessary,r.visible,r.minimum.lines,r.units,r.files,r.opens,r.depth].join(' | ')+' |');
  }
  out.push('',
    '分支出口指拥有两个及以上去向的业务节点的出边。示意路径可以多次经过同一节点。每条边和终点只计一次。覆盖结果只描述图内已标注的选择，不能推断项目测试覆盖率。',
    '',
    '业务图起初不要求读代码。首层行是点开「关键代码」时先展示的部分判定依据，优先呈现改变结果的条件和输出。只读首层可能漏掉必要的参数、装配或例外。其余判定行、完整片段和原文件可以按需展开。',
    '',
    '判定行由评审者指定，每组写明删去后可能产生的误读。展开行包括推荐路径上选中的片段和过渡片段。最少行在当前图各节点可打开的完整片段中求解，含可用的双向引用，要求覆盖相同的判定行，并计入沿途必经片段。先最小化去重行数，再最小化片段个数。语义上也许有其他证法，脚本只比较给定行集。',
    '',
    '定义行按涉及的完整函数、声明或配置范围统计。文件行按相同文件的完整行数统计。所有数量以文件和行号去重，起止行均计入。空行和注释计入展示范围。这些基线不能代表人的阅读时长或阅读量。',
    '',
    '打开片段列统计沿链接逐个核查时打开的不同片段数。最深跳数是推荐路径中从节点首个所选片段继续查看本仓关联依据的最大层数，含调用、对照和数据关系。选节点、滚动、回退和重复查看不计。该数字不等于端到端点击次数。'
  );
  if(brief) return out.join('\n')+'\n';
  for (const r of rows) {
    out.push('', '## '+r.name+' · '+r.title, '',
      '[打开功能图](../../index.html#atlas/'+r.id+'/'+r.from[0].node+') · [图数据](../../examples/atlas/'+r.id+'.flow.json) · [固定提交](https://github.com/'+r.repo+'/tree/'+r.pin+')', '',
      '**'+r.question+'**', '', r.answer, '',
      '从 '+r.from.map(p=>'`'+p.node+'.'+p.id+'`').join('、')+' 开始。推荐按以下顺序核查。','');
    for(const p of r.paths) {
      const owner=r.from.find(f=>f.id===p[0]);
      const href='../../index.html#atlas/'+r.id+'/'+owner.node+'/'+p.join('~');
      out.push('- ['+p.map(s=>'`'+s+'`').join(' → ')+']('+href+')');
    }
    if(r.first) out.push('','「关键代码」先展示 '+r.first.map(id=>'`'+id+'`').join('、')+' 中的 '+r.firstLines+' 行。');
    if (r.note) out.push('',r.note);
    if(r.bridges.length)out.push('', '用于连接片段的中间引用有 '+r.bridges.join('、')+'，已计入展开行与打开次数。');
    const advice=r.minimum.lines===r.visible && r.minimum.refs.length===r.opens
      ? '推荐路径达到图内相同判定行的最小覆盖。'
      : '另一组可达片段覆盖相同判定行，共 '+r.minimum.lines+' 行，需打开 '+r.minimum.refs.length+' 段。该组含 '+
        r.minimum.refs.map(s=>'`'+s+'`').join('、')+'，未按导航成本排序。';
    out.push('',advice, '',
      '| 片段 | 判定行 | 展开范围 | 定义范围 | 删去可能造成的误读 |',
      '| --- | --- | --- | --- | --- |');
    for(const x of r.details)out.push('| `'+x.id+'` · `'+x.file+'` | '+x.lines+' | '+asRange(x.shown)+' | ['+asRange(x.unit)+']('+source(r,x)+') | '+x.omit+' |');
    const miss=Object.entries(r.coverage).flatMap(([k,v])=>v.missing.map(id=>k+' / '+id));
    if(miss.length) out.push('', '尚未走到的项目有 '+miss.join('、')+'。');
  }
  out.push('', '## 可重复核查','',
    '精确搜索只用于评审。每次选择一个尚未覆盖的行号，分别加入可覆盖它的片段。若还没有从业务节点进入这些片段的路径，继续补齐入口或连接片段。已用行数加上未覆盖的判定行是代价下界。若无法优于现有结果就停止这条分支。单题上限为 128 个片段、128 个判定行和 10,000 个搜索状态，超出时报告需要拆题，不再声称求得最小值。','',
    '例如，直接可达的 6 行片段包含关键第 4 行。另一处恰好只显示这一行，却必须先通过另一文件的 12 行片段。两条路径总代价分别为 6 和 13 行。若显示范围是同一文件的 1–3 与 3–5 行，去重后共 5 行。可运行[小图测试](../../tests/atlas-evaluation.test.mjs)，其中 150 个固定种子小图逐一与全子集枚举结果比对。','',
    '在仓库根目录使用 Node.js 24。默认读取 [评审清单](questions.json)、图与归档片段，核验版本、摘要、锚点、关联路径和行号。无需运行目标仓库。补充本地 Git 检出后可复核原始文件、提取结果和整文件摘要。每个检出应与对应图的固定提交完全一致。','',
    '```sh','node scripts/atlas-evaluation.mjs --check','node scripts/atlas-evaluation.mjs --brief',
    'node scripts/atlas-evaluation.mjs --json','node --test tests/atlas-evaluation.test.mjs','node scripts/atlas-evaluation.mjs --graph mysql --repo mysql=/path/to/mysql','```','');
  return out.join('\n');
}

// Reading tasks are optional. Projects outside this manifest have no effect
// on the published audit and can still be explored independently.
export function taskGraphs(questions, ids = new Set()) {
  const selected=ids.size?[...ids]:Object.keys(questions);
  demand(selected.length>0,'No questions to evaluate');
  return selected.map(id=>{
    demand(Object.hasOwn(questions,id),'No reading task for '+id);
    const files=atlasFiles(id),graph=readDocument(files.source);
    demand(graph.id===id,'Graph file and id disagree');
    return hydrateAtlas(graph,readDocument(files.snapshot));
  });
}

function cli(args) {
  const base=join(atlasRoot,'docs/atlas');
  const dest=join(base,'measurements.md');
  const questions=readDocument(join(base,'questions.json'));
  const flags=new Set(), repos=new Map(), ids=new Set();
  const usage='node scripts/atlas-evaluation.mjs [--brief | --json | --write | --check] [--graph id] [--repo id=/git/checkout]';
  while(args.length) {
    const a=args.shift();
    if (a==='--help') return console.log(usage);
    if (a==='--graph'&&args.length) ids.add(args.shift());
    else if (a==='--repo'&&args.length) {
      const p=args.shift(),i=p.indexOf('=');
      demand(i>0&&i<p.length-1,'Use --repo graphId=/path');
      repos.set(p.slice(0,i),p.slice(i+1));
    } else if (['--brief','--json','--write','--check'].includes(a)) flags.add(a);
    else throw new Error(usage);
  }
  demand(flags.size<=1 && !(ids.size&&(flags.has('--write')||flags.has('--check'))),usage);
  const graphs=taskGraphs(questions,ids);
  const selected=new Set(graphs.map(g=>g.id));
  for(const id of [...ids,...repos.keys()]) demand(selected.has(id),'Not selected: '+id);
  for(const [id,dir] of repos) {
    const files=atlasFiles(id);
    const live=extractAtlas(readDocument(files.source),dir);
    demand(isDeepStrictEqual(readDocument(files.snapshot),live),'Git source mismatch for '+id);
  }
  const rows=graphs.map(g=>measure(g,questions[g.id]));
  if(flags.has('--json'))return console.log(JSON.stringify(rows,null,2));
  const md=markdown(rows,flags.has('--brief'));
  if(flags.has('--write'))writeFileSync(dest,md);
  else if(flags.has('--check')) {
    demand(readFileSync(dest,'utf8').replaceAll('\r\n','\n')===md, 'Outdated measurements. Review questions and run --write.');
    console.log('Checked',rows.length,'graphs,',repos.size,'local checkouts');
  } else process.stdout.write(md);
}
if(import.meta.main) {
  try { cli(process.argv.slice(2)); }
  catch(error) { console.error('Atlas evaluation:',error.message); process.exitCode=1; }
}
