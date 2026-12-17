import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atlasCatalog, atlasFiles, atlasRoot, extractAtlas, hydrateAtlas, normalizeGraph, readDocument } from '../lib/atlas.mjs';
import { questionFor, readerAssets } from '../scripts/reader-assets.mjs';

const sha=x=>createHash('sha256').update(x).digest('hex');
const contents='import { local } from "./lib.js";\nthrow new Error("do not run me");\nlocal("</script><script>injected()</script>");\n';
const other='export const local = text => text;\n';
const sources={'lib.js':other,'main.js':contents};
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'atlas-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const files=Object.fromEntries(Object.entries(sources).map(([file,content])=>{
    writeFileSync(join(dir,file),content);
    return [file,sha(content)];
  }));
  const pin=sha(JSON.stringify(files)), index=join(dir,'cache');
  mkdirSync(index);
  writeFileSync(join(index,'manifest.json'),JSON.stringify({format:'invaria-index/1',files,snapshot:pin}));
  const graph={schema:'invaria-flow/1',id:'demo',title:'局部调用示例',pin,start:'use',
    nodes:[{id:'use',kind:'result',label:'结果',terminal:true,refs:[{file:'main.js',line:3,match:'local(',deps:[
      {to:'impl',why:'项目内声明',symbol:'local',line:3},
      {external:'Error',type:'standard',why:'标准内置对象'}]}]}],edges:[],
    context:[{id:'impl',file:'lib.js',line:1,match:'export const local'}]};
  return {dir,graph,index};
}
function exportReader(dest,...args){
  execFileSync(process.execPath,['scripts/build-atlas.mjs',dest,...args],{cwd:atlasRoot});
  return readFileSync(dest,'utf8');
}

test('catalog snapshots and optional questions resolve to real lines', async()=>{
  const {data}=await readerAssets({withFormal:false});
  assert.equal(data.atlas[0].id,'scau');
  assert.ok(!data.formal);
  const graphs=atlasCatalog();
  const required=['scau','scau-logs','scau-reconnect','pi','harness','deepseek','redis','mysql'];
  for(const id of required){
    const g=graphs.find(v=>v.id===id);
    assert.ok(g?.metrics.refs>g.nodes.length,id);
    assert.equal(g.metrics.representedEdges,g.edges.length,id);
    assert.ok(data.atlas.find(v=>v.id===id).question.required.length>0);
    assert.ok(g.license?.content,id);
  }
  const g={...graphs[0]},q=readDocument(join(atlasRoot,'docs/atlas/questions.json'))[g.id];
  delete g.reading;
  assert.throws(()=>questionFor(g,{...q,pin:'0'.repeat(40)}),/Invalid key excerpt/);
  assert.throws(()=>questionFor(g,{...q,required:[{...q.required[0],lines:'0-1'}]}),/Invalid key excerpt/);
  assert.equal(questionFor(g,null),null);
});

test('rejects unbound local links, orphan definitions, stale graphs and changed excerpts',t=>{
  const {dir,graph,index}=fixture(t);
  const snap=extractAtlas(graph,dir,index);
  const view=hydrateAtlas(graph,snap);
  assert.deepEqual(view.nodes[0].refs[0].lines,[contents.split('\n')[2]]);
  assert.equal(view.nodes[0].refs[0].id,'ref0_0');
  assert.equal(view.indexed,true);
  const r=graph.nodes[0].refs[0];
  r.deps[0].to='other';
  assert.throws(()=>normalizeGraph(graph),/Unresolved internal/);
  r.deps[0].to='impl';
  r.deps[0].symbol='wrong';
  assert.throws(()=>extractAtlas(graph,dir,index),/Unmatched dependency/);
  delete r.deps;
  assert.throws(()=>normalizeGraph(graph),/Unreachable context/);
  const files=atlasFiles('scau'), real=readDocument(files.source), data=readDocument(files.snapshot);
  assert.throws(()=>hydrateAtlas({...real,title:'changed'},data),/Outdated atlas/);
  data.samples[Object.keys(data.samples)[0]][0]='modified';
  assert.throws(()=>hydrateAtlas(real,data),/checksum mismatch/);
});

test('rejects unsafe paths, bad pins, modified local files and index substitution',t=>{
  const {dir,graph,index}=fixture(t);
  for(const file of ['.git/config','/etc/hosts','../outside','nested/../file','dir\\file','x:y']){
    const bad=structuredClone(graph);bad.context[0].file=file;
    assert.throws(()=>extractAtlas(bad,dir,index),/Invalid relative/);
  }
  assert.throws(()=>extractAtlas({...graph,pin:'a'.repeat(64)},dir,index),/index version/);
  writeFileSync(join(dir,'lib.js'),other+'// changed\n');
  assert.throws(()=>extractAtlas(graph,dir,index),/Source index mismatch/);
  const p=join(index,'manifest.json'), m=readDocument(p);
  m.files['lib.js']=sha(other+'// changed\n');
  writeFileSync(p,JSON.stringify(m));
  assert.throws(()=>extractAtlas(graph,dir,index),/index checksum/);
});

test('Git extraction is pinned and compares the working file to its corresponding blob',t=>{
  const {dir,graph}=fixture(t);
  const git=(...args)=>execFileSync('git',args,{cwd:dir,encoding:'utf8'}).trim();
  git('init','--quiet');
  git('add','lib.js','main.js');
  git('-c','user.name=Reader','-c','user.email=reader@example.invalid','-c','commit.gpgsign=false',
    '-c','core.hooksPath=/dev/null','commit','-qm','fixture');
  graph.pin=git('rev-parse','HEAD');
  const snap=extractAtlas(graph,dir);
  assert.equal(hydrateAtlas(graph,snap).indexed,false);
  assert.throws(()=>extractAtlas({...graph,pin:'0'.repeat(40)},dir),/Checkout does not match/);
  writeFileSync(join(dir,'main.js'),contents.replaceAll('\n','\r\n'));
  assert.deepEqual(extractAtlas(graph,dir),snap);
  writeFileSync(join(dir,'main.js'),contents+'// uncommitted\n');
  assert.throws(()=>extractAtlas(graph,dir),/Checkout differs/);
});

test('custom HTML is self-contained, does not evaluate source or include unrelated reports',t=>{
  const {dir,graph,index}=fixture(t);
  const src=join(dir,'demo.json'), dest=join(dir,'report.html');
  writeFileSync(src,JSON.stringify(graph));
  const html=exportReader(dest,'--graph',src,'--repo',dir,'--index',index);
  assert.equal((html.match(/<\/script>/g)||[]).length,1);
  assert.ok(html.includes('\\u003c/script\\u003e'));
  assert.ok(!html.includes('do not run me'));
  assert.ok(!html.includes('SCAU-Link'));
  assert.ok(!html.includes('const FormalReader'));
  assert.ok(!html.includes('saleor-behavior'));
  assert.ok(!html.includes('sqlite.mjs'));
  assert.ok(!html.match(/<script[^>]+src=|<link[^>]+https?:\/\//));
  assert.doesNotThrow(()=>new Function(html.split('<script type="module">')[1].split('</script>')[0]));
  assert.equal(exportReader(dest,'--graph',src,'--repo',dir,'--index',index),html);
});


test('personal reading lists are local, ordered, checked and optional', t=>{
  const {dir,graph,index}=fixture(t);
  const r={question:'Which source?',answer:'The implementation.',required:[{ref:'impl'},{ref:'ref0_0',lines:'3'}]};
  const normalized=normalizeGraph({...graph,reading:r});
  const view=questionFor(normalized,{pin:'unrelated'});
  assert.deepEqual(view.required,[{ref:'impl',lines:[1]},{ref:'ref0_0',lines:[3]}]);
  const q={...r,pin:graph.pin,first:['ref0_0']};
  const pri=questionFor(normalizeGraph(graph),q);
  assert.deepEqual(pri.required.map(it=>it.ref),['ref0_0','impl']);
  assert.equal(pri.startCount,1);
  for(const first of [[],['impl','impl'],['outside']]) {
    assert.throws(()=>questionFor(normalizeGraph(graph),{...q,first}),/priority/);
  }
  const badReadings=[
    null,{}, {...r,pin:graph.pin}, {...r,question:''}, {...r,answer:null}, {...r,note:'  '},
    {...r,required:[]}, {...r,required:[{ref:'outside'}]}, {...r,required:[{ref:'impl'},{ref:'impl'}]},
    {...r,required:Array.from({length:33},()=>({ref:'impl'}))},
    ...['','2','4','3-2','03','3,3','3, 4','3-4',null,3].map(lines=>({...r,required:[{ref:'ref0_0',lines}]}))
  ];
  for(const reading of badReadings) {
    assert.throws(()=>extractAtlas({...graph,reading},dir,index),/Invalid key excerpt/,JSON.stringify(reading));
  }
  const src=join(dir,'mine.json'), dest=join(dir,'mine.html');
  writeFileSync(src,JSON.stringify({...graph,reading:r}));
  const html=exportReader(dest,'--graph',src,'--repo',dir,'--index',index);
  assert.ok(html.includes('"required":[{"ref":"impl","lines":[1]},{"ref":"ref0_0","lines":[3]}]'));
});

test('skill example can export to an offline reader without Git, models or database', t=>{
  const example=join(atlasRoot,'skills/invaria-flow/references/example');
  const src=join(example,'display.flow.json'), graph=readDocument(src);
  const {index,dir}=fixture(t);
  const files=Object.fromEntries(['labels.py','profile.py'].map(file=>[file,sha(readFileSync(join(example,file)))]));
  const snapshot=sha(JSON.stringify(files));
  assert.equal(snapshot,graph.pin);
  writeFileSync(join(index,'manifest.json'),JSON.stringify({format:'invaria-index/1',files,snapshot}));
  const html=exportReader(join(dir,'display.html'),'--graph',src,'--repo',example,'--index',index);
  const data=JSON.parse(html.split('const DATA=')[1].split(';\nconst ICONS=')[0]);
  assert.deepEqual(data.atlas.map(g=>g.id),['display']);
  assert.equal(data.atlas[0].indexed,true);
  assert.ok(!data.formal);
  assert.deepEqual(data.atlas[0].question.required.map(item=>item.ref),graph.reading.required.map(item=>item.ref));
  assert.ok(data.atlas[0].question.required.some(item=>item.ref==='clean'));
});
