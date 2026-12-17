import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { atlasRefs, readDocument } from '../lib/atlas.mjs';
import { diagramCoverage, measure, shortestCover, taskGraphs } from '../scripts/atlas-evaluation.mjs';
import { checkArchive } from '../scripts/atlas-probes.mjs';

const ref=(id,file,start,end,...links)=>({id,file,start,end,deps:links.map(to=>({to}))});

test('The minimum must pay for a path to each source excerpt',()=>{
  const refs=[
    ref('landing','bridge',1,12,'leaf'),
    ref('leaf','f',4,4,'landing'),
    ref('unreachable','f',4,4),
    ref('direct','f',1,6)
  ];
  const wanted=new Set(['f:4']);
  assert.deepEqual(shortestCover(refs,new Set(['landing','direct']),wanted),{lines:6,refs:['direct']});
  assert.equal(shortestCover(refs,new Set(['landing']),wanted).lines,13);
  assert.throws(()=>shortestCover(refs,new Set(),wanted),/lack a path/);
});

test('Exhausting the search budget cannot return a guessed minimum',()=>{
  const refs=[ref('r','f',1,2)];
  const roots=new Set(['r']);
  assert.throws(()=>shortestCover(refs,roots,new Set(['f:1']),null,1),/Search limit/);
  assert.throws(()=>shortestCover(Array(129).fill(refs[0]),roots,new Set(['f:1'])),/Split the task/);
});

test('Overlapping ranges count once, ties prefer fewer excerpts',()=>{
  const split=[ref('one','f',1,3,'two'),ref('two','f',3,5)];
  const need=new Set(['f:1','f:5']);
  assert.equal(shortestCover(split,new Set(['one']),need).lines,5);
  const refs=[...split,ref('whole','f',1,5)];
  assert.deepEqual(shortestCover(refs,new Set(['one','whole']),need),{lines:5,refs:['whole']});
});

// Compare the branch-and-bound result to an independent exhaustive search.
// Small generated graphs include shared lines, multiple roots and cycles.
test('Exact coverage agrees with all subsets of 150 deterministic graphs',()=>{
  let seed=112358;
  const random=n=>{seed=(1664525*seed+1013904223)>>>0;return Math.floor(seed/4294967296*n);};
  for(let i=0;i<150;i++){
    const n=4+random(4);
    const refs=Array.from({length:n},(_,j)=>{
      const start=1+random(6);
      return ref('r'+j,'f'+random(2),start,start+random(3));
    });
    const roots=new Set(['r0']);
    for(let j=0;j<n;j++){
      if(random(4)===0) roots.add('r'+j);
      for(let k=0;k<n;k++) if(k===j+1||random(5)===0)refs[j].deps.push({to:'r'+k});
    }
    const needed=new Set([1,2,3].map(()=>{const r=refs[random(n)];return r.file+':'+r.start;}));
    let lines=Infinity,opens=Infinity;
    for(let mask=1;mask<2**n;mask++){
      const selection=refs.filter((_,k)=>mask&(1<<k));
      const reachable=new Set(selection.filter(r=>roots.has(r.id)).map(r=>r.id));
      let expanded=true;
      while(expanded){
        expanded=false;
        for (const r of selection) if (!reachable.has(r.id) &&
            selection.some(p=>reachable.has(p.id) && p.deps.some(d=>d.to===r.id))) {
          reachable.add(r.id);
          expanded=true;
        }
      }
      if(reachable.size!==selection.length) continue;
      const covered=new Set();
      for(const r of selection) for(let l=r.start;l<=r.end;l++)covered.add(r.file+':'+l);
      if (![...needed].every(k=>covered.has(k)))continue;
      if(covered.size<lines||covered.size===lines && selection.length<opens){
        lines=covered.size;opens=selection.length;
      }
    }
    const result=shortestCover(refs,roots,needed,new Set(refs.map(r=>r.id)));
    assert.deepEqual([result.lines,result.refs.length],[lines,opens],'graph '+i);
  }
});

test('Coverage counts fork exits, revisits and outcomes separately',()=>{
  const g={nodes:[{id:'a'},{id:'b',terminal:true},{id:'c',terminal:true}],
    edges:[{id:'again',from:'a',to:'a',kind:'loop'},{id:'ok',from:'a',to:'b'},{id:'error',from:'a',to:'c'}],
    scenarios:[{walk:['a','a','a','b']}]};
  const report=diagramCoverage(g);
  assert.deepEqual(report.branches,{covered:2,total:3,missing:['error']});
  assert.deepEqual(report.loops,{covered:1,total:1,missing:[]});
  assert.deepEqual(report.outcomes,{covered:1,total:2,missing:['c']});
});

test('Only graphs named in the optional reading tasks are evaluated',()=>{
  const cases=readDocument(new URL('../docs/atlas/questions.json',import.meta.url));
  assert.deepEqual(taskGraphs({mysql:cases.mysql}).map(g=>g.id),['mysql']);
  assert.throws(()=>taskGraphs({mysql:cases.mysql},new Set(['unlisted'])),/No reading task/);
});

test('Reading tasks are pinned and anchored in reachable definitions',()=>{
  const cases=readDocument(new URL('../docs/atlas/questions.json',import.meta.url));
  for(const g of taskGraphs(cases)){
    const q=cases[g.id];
    assert.ok(q,g.id);
    const report=measure(g,q);
    assert.ok(report.visible>=report.minimum.lines && report.minimum.lines>=report.necessary);
    if(q.first) assert.ok(report.firstLines>0 && report.firstLines<=report.necessary);
    assert.ok(report.files>=report.units && report.units>=report.necessary);
    assert.equal(report.opens,report.details.length+report.bridges.length);
    assert.throws(()=>measure(g,{...q,pin:'0'.repeat(40)}),/Expected a question/);
    const moved=structuredClone(q);
    moved.required[0].lines='0';
    assert.throws(()=>measure(g,moved),/outside/);
    const broken=structuredClone(q);
    broken.paths[0].push('unknownFragment');
    assert.throws(()=>measure(g,broken),/Broken hop/);
    assert.throws(()=>measure(g,{...q,first:['unknownFragment']}),/must be required/);
    assert.throws(()=>measure(g,{...q,first:[q.required[0].ref,q.required[0].ref]}),/distinct first/);
  }
});

test('Frozen study uses the issued snippets, independent of later graph edits',()=>{
  const {code,graph,measurements}=checkArchive(1);
  assert.equal(code.length,8);
  assert.equal(code.flatMap(q=>q.snippets).flatMap(s=>s.lines).length,195);
  assert.equal(measurements.reduce((t,r)=>t+r.necessary,0),96);
  for(const [i,row] of graph.entries()) {
    assert.equal(row.question,code[i].question);
    assert.equal(row.assumptions,code[i].assumptions);
    assert.equal(row.snippets,undefined);
    assert.equal(code[i].nodes,undefined);
  }
});

test('Comparing the same eight prompts excludes the two new tasks',()=>{
  const before=checkArchive(1),after=checkArchive(2);
  const prompt=({question,assumptions})=>[question,assumptions];
  assert.deepEqual(before.code.map(prompt),after.code.slice(0,8).map(prompt));
  assert.deepEqual(after.code.map(prompt),after.graph.map(prompt));
  assert.deepEqual(after.code.map(prompt),after.key.map(prompt));
  const scope=rows=>['opens','visible'].map(key=>rows.reduce((n,r)=>n+r[key],0));
  assert.deepEqual(scope(before.measurements),[31,195]);
  assert.deepEqual(scope(after.measurements.slice(0,8)),[58,410]);
  assert.deepEqual(scope(after.measurements),[75,520]);
  assert.equal(after.code.flatMap(q=>q.snippets).flatMap(s=>s.lines).length,523);
  assert.equal(after.key.flatMap(q=>q.snippets).flatMap(s=>s.lines).length,282);
});

test('The additional first-view check contains exactly the issued 166 lines',()=>{
  const second=checkArchive(2),third=checkArchive(3);
  const prompt=({question,assumptions})=>[question,assumptions];
  assert.deepEqual(third.first.map(prompt),second.key.map(prompt));
  assert.equal(third.first.flatMap(i=>i.snippets).length,36);
  assert.equal(third.first.flatMap(i=>i.snippets).flatMap(s=>s.lines).length,166);
  assert.equal(third.measurements.reduce((n,r)=>n+r.firstLines,0),166);
  const report=readFileSync(new URL('../docs/atlas/evaluation.md',import.meta.url),'utf8');
  const additional=third.measurements.flatMap(r=>r.details.filter(d=>!r.first.includes(d.id)));
  assert.equal(additional.length,39);
  for(const d of additional)assert.ok(report.includes('`'+d.id+'`'),d.id);
});

test('The two extra decision lines were already in the issued full snippets',()=>{
  const old=checkArchive(2).measurements,latest=checkArchive(3).measurements;
  const changes=[];
  for(const [i,r] of latest.entries()){
    assert.deepEqual(r.details.map(d=>[d.id,d.shown]),old[i].details.map(d=>[d.id,d.shown]));
    for(const [j,d] of r.details.entries()){
      const prev=old[i].details[j].lines;
      if(prev!==d.lines) changes.push([r.id,d.id,prev,d.lines]);
    }
  }
  assert.deepEqual(changes,[
    ['redis','get','329-330','326,329-330'],
    ['cover','encodeCall','213-214,219-223','213-214,218-223']
  ]);
});

test('Published scores reflect the separate review and match its four limits',()=>{
  const ratings=readDocument(new URL('../docs/atlas/ratings.json',import.meta.url));
  const cases=readDocument(new URL('../docs/atlas/questions.json',import.meta.url));
  const report=readFileSync(new URL('../docs/atlas/evaluation.md',import.meta.url),'utf8');
  const limits={diagram:30,source:30,context:25,navigation:15};
  for(const [id,score] of Object.entries(ratings)){
    assert.ok(Object.hasOwn(cases,id));
    const parts=Object.keys(limits).map(k=>{
      assert.ok(Number.isInteger(score[k])&&score[k]>=0&&score[k]<=limits[k],id+' '+k);
      return score[k];
    });
    assert.equal(parts.reduce((s,n)=>s+n,0),score.total);
    assert.ok(report.includes('| '+parts.join(' | ')+' | **'+score.total+'** | '+score.reason+' |'),id);
  }
});

test('Report links follow existing graph nodes and forward or reverse references',()=>{
  const cases=readDocument(new URL('../docs/atlas/questions.json',import.meta.url));
  const graphs=new Map(taskGraphs(cases).map(g=>[g.id,g]));
  for(const doc of ['evaluation','measurements']){
    const md=readFileSync(new URL('../docs/atlas/'+doc+'.md',import.meta.url),'utf8');
    const links=[...md.matchAll(/#atlas\/([\w-]+)\/([\w-]+)(?:\/([\w~-]+))?\)/g)];
    assert.ok(links.length);
    for(const [link,id,node,trail] of links){
      const g=graphs.get(id);
      assert.ok(g,link);
      const start=g.nodes.find(n=>n.id===node);
      assert.ok(start,link);
      if(!trail)continue;
      const path=trail.split('~');
      assert.ok(start.refs.some(r=>r.id===path[0]),link);
      const refs=new Map(atlasRefs(g).map(r=>[r.id,r]));
      const points=(a,b)=>refs.get(a).deps?.some(d=>d.to===b);
      for(let i=1;i<path.length;i++){
        const a=path[i-1],b=path[i];
        assert.ok(refs.has(b)&&(points(a,b)||points(b,a)),link);
      }
    }
  }
});
