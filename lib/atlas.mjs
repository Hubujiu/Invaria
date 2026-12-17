// Optional, source-only reader for invaria-flow/1. Only the selected git
// blobs are read. No imports, build hooks, repository code or queries run.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const atlasRoot = fileURLToPath(new URL('../', import.meta.url));
export const readDocument = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const digest = content => createHash('sha256').update(content).digest('hex');
const checksum = obj => digest(JSON.stringify(obj));
const isID = x => typeof x === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,95}$/.test(x);
const isLine = x => Number.isSafeInteger(x) && x > 0;
const text = x => typeof x === 'string' && x.trim().length > 0;
const check = (condition, message) => { if (!condition) throw new Error(message); };
const list = (v, name) => {
  check(Array.isArray(v), 'Expected array for ' + name);
  return v;
};
function indexById(items, group) {
  const byId = new Map();
  for (const item of list(items,group)) {
    check(isID(item?.id) && !byId.has(item.id), 'Invalid or duplicate '+group+' id '+item?.id);
    byId.set(item.id, item);
  }
  return byId;
}
function accessible(first, adjacent) {
  const found = new Set(first);
  for (const id of found) for (const linked of adjacent.get(id) || []) found.add(linked);
  return found;
}
export function atlasPath(name) {
  check(text(name) && !/[\\:\x00-\x1f\x7f]/.test(name) &&
    name.split('/').every(part => !['.','..','','.git'].includes(part.toLowerCase())),
    'Invalid relative file path: '+name);
  return name;
}
export function atlasFiles(id, base = atlasRoot) {
  check(isID(id), 'Invalid graph id');
  return { source: join(base,'examples/atlas',id+'.flow.json'), snapshot: join(base,'vendor/atlas',id+'.json') };
}
function validateGraph(g) {
  check(g.schema === 'invaria-flow/1' && isID(g.id) && text(g.title), 'Expected a named invaria-flow/1 graph');
  check(typeof g.pin === 'string' && /^[\da-f]{40}([\da-f]{24})?$/.test(g.pin), 'Expected full git revision or source index digest');
  for(const prop of ['name','purpose','category','language','boundary']) check(text(g[prop]),'Expected text in '+prop);
  if (g.repo != null)
    check(typeof g.repo === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(g.repo), 'Use owner/repository for GitHub attribution');
  if (g.licenseFile != null) atlasPath(g.licenseFile);
  const nodes = indexById(g.nodes,'node'), edges = indexById(g.edges,'edge');
  check(nodes.has(g.start) && nodes.has(g.focus), 'Missing start or focus node');
  const outs = new Map(), ins = new Map(), pending = new Map(), ends = new Set();
  const graphPaths = new Map();
  for (const [id, n] of nodes) {
    check(text(n.label) && text(n.kind) && n.refs.length > 0, 'Missing label, kind or references at '+id);
    check(typeof (n.terminal ?? false) === 'boolean' && typeof (n.virtual ?? false) === 'boolean', 'Bad terminal or virtual flag at '+id);
    check(text(n.summary) && (!n.entity || text(n.entity)), 'Missing node summary or invalid entity at '+id);
    outs.set(id, new Set()); ins.set(id, new Set()); pending.set(id,0);
    graphPaths.set(id, new Map());
    if (n.terminal) ends.add(id);
  }
  const conditions = new Set();
  for (const [id,e] of edges) {
    check(nodes.has(e.from) && nodes.has(e.to) && text(e.when) && text(e.signal), 'Incomplete edge '+id);
    const key = JSON.stringify([e.from,e.when.trim()]);
    check(!conditions.has(key) && !outs.get(e.from).has(e.to), 'Ambiguous edge '+id);
    conditions.add(key); outs.get(e.from).add(e.to); ins.get(e.to).add(e.from);
    graphPaths.get(e.from).set(e.to,e);
    if (e.kind !== 'loop') pending.set(e.to,pending.get(e.to)+1);
  }
  for (const [id,n] of nodes) {
    const count=outs.get(id).size;
    check((count===0)===ends.has(id), 'Terminal mismatch at '+id);
    check(n.kind!=='decision'||count>=2, 'Missing alternative at '+id);
  }
  check(accessible([g.start],outs).size===nodes.size && accessible(ends,ins).size===nodes.size, 'Unreachable node or outcome');
  const queue = [...nodes.keys()].filter(id=>!pending.get(id));
  for (const id of queue) {
    for (const e of graphPaths.get(id).values()) {
      if (e.kind === 'loop') {
        check(accessible([e.to],outs).has(id), 'Broken loop '+e.id);
        continue;
      }
      const deps = pending.get(e.to)-1;
      pending.set(e.to,deps); if (!deps) queue.push(e.to);
    }
  }
  check(queue.length===nodes.size, 'Cycle without a marked loop');
  for (const [id,scenario] of indexById(g.scenarios,'scenario')) {
    const route=list(scenario.walk,'walk');
    check(route[0]===g.start && ends.has(route.at(-1)), 'Incomplete scenario '+id);
    check(Boolean(scenario.proof) !== (scenario.illustration===true), 'Unknown scenario origin '+id);
    for (let i=0;i<route.length;i++) {
      const edge=i?graphPaths.get(route[i-1])?.get(route[i]):{};
      check(nodes.has(route[i]) && edge && [nodes.get(route[i]),edge].every(v=>!v.path || v.path===scenario.path), 'Impossible step '+i+' in '+id);
    }
  }
}
export function atlasRefs(g) { return [...g.nodes.flatMap(n=>n.refs), ...g.context]; }

// A graph may supply one focused, ordered reading list. Line numbers refer
// exclusively to that graph's local, checked references.
export function expandReading(g, reading) {
  const valid=(condition,scope)=>check(condition,'Invalid key excerpt in '+g.id+': '+scope);
  const fields=(item,allowed)=>item && typeof item==='object' && !Array.isArray(item) &&
    Object.keys(item).every(k=>allowed.includes(k));
  valid(fields(reading,['question','answer','required','note']) && text(reading.question) && text(reading.answer) &&
    (!Object.hasOwn(reading,'note')||text(reading.note)),'question');
  valid(Array.isArray(reading.required) && reading.required.length>=1 && reading.required.length<=32,'required');
  const refs=new Map(atlasRefs(g).map(r=>[r.id,r])), seen=new Set();
  const required=reading.required.map(item=>{
    valid(fields(item,['ref','lines']) && refs.has(item.ref) && !seen.has(item.ref),'ref');
    const {ref}=item, r=refs.get(ref), selected=[];
    seen.add(ref);
    const lines=Object.hasOwn(item,'lines')?item.lines:r.start+'-'+r.end;
    valid(text(lines),ref);
    for(const part of lines.split(',')) {
      valid(/^[1-9]\d*(-[1-9]\d*)?$/.test(part),ref);
      const [start,end=start]=part.split('-').map(Number);
      valid(isLine(start) && isLine(end) && start>=r.start && start<=end && end<=r.end &&
        (!selected.length || selected.at(-1)<start),ref);
      for(let i=start;i<=end;i++) selected.push(i);
    }
    return {ref,lines:selected};
  });
  return {question:reading.question,answer:reading.answer,required,note:reading.note};
}

export function normalizeGraph(input) {
  const g=structuredClone(input);
  g.name ??= g.repo?.split('/').at(-1) || g.title;
  g.category ??= '功能图';
  g.language ??= '源码';
  g.purpose ??= g.title;
  g.boundary ??= '按固定版本中的选定源码整理，只展示已标注的路径。';
  g.focus ??= g.start;
  g.scenarios ??= [];
  g.context ??= [];
  for(const n of list(g.nodes,'nodes')) {
    n.summary ??= n.caption || n.label;
    for (const [i,ref] of list(n.refs,'refs').entries()) ref.id ??= 'ref'+g.nodes.indexOf(n)+'_'+i;
  }
  validateGraph(g);
  const refs=indexById(atlasRefs(g),'reference'), links=new Map();
  for (const [id,r] of refs) {
    atlasPath(r.file);
    check(text(r.match)&&!/[\r\n]/.test(r.match)&&isLine(r.line), 'Expected single-line match at '+id);
    r.start ??= r.line; r.end ??=r.line;
    // Keep the evidence format in sync with check_graph.py. Never silently trim
    // a declaration or a return. A longer argument can use several linked refs.
    check(isLine(r.start)&&isLine(r.end)&&r.start<=r.line && r.line<=r.end && r.end-r.start<18, 'Range must include anchor and be at most 18 lines at '+id);
    r.symbol ??= r.label || r.file.split('/').at(-1);
    r.why ??= r.label || g.nodes.find(n=>n.refs.includes(r))?.summary || '声明位置';
    check(text(r.symbol) && text(r.why), 'Missing symbol or explanation at '+id);
    links.set(id,[]);
    for (const d of list(r.deps??[],'dependencies')) {
      check(text(d.why) && (Object.hasOwn(d,'to')!==Object.hasOwn(d,'external')) && text(d.to??d.external), 'Choose a local or external reference and explain it at '+id);
      if (d.to) {
        check(refs.has(d.to), 'Unresolved internal reference '+id+' → '+d.to);
        links.get(id).push(d.to);
      } else check(['library','service','standard','dynamic'].includes(d.type), 'Specify external dependency type at '+id);
      if (d.line!=null) check(isLine(d.line)&&d.line>=r.start&&d.line<=r.end, 'Dependency line outside excerpt at '+id);
      if (d.symbol!=null) check(text(d.symbol),'Invalid dependency symbol at '+id);
    }
  }
  const visible=accessible(g.nodes.flatMap(n=>n.refs.map(r=>r.id)),links);
  const missing=g.context.filter(r=>!visible.has(r.id)).map(r=>r.id);
  check(!missing.length, 'Unreachable context: '+missing.join(', '));
  if(Object.hasOwn(g,'reading')) expandReading(g,g.reading);
  return g;
}

const git = (cwd, ...args) => execFileSync('git', ['--no-replace-objects', ...args],{
  cwd,stdio:['ignore','pipe','pipe'],maxBuffer:8*1024*1024,timeout:30000,
  env:{...process.env, GIT_NO_LAZY_FETCH:'1', GIT_TERMINAL_PROMPT:'0'}
});
function readPinnedSource(dir,pin,file,index) {
  const name=atlasPath(file);
  const path=resolve(dir,name);
  check(realpathSync(path)===path && statSync(path).isFile(), 'Require a regular file: '+name);
  check(statSync(path).size<=8*1024*1024, 'Source exceeds 8 MiB: '+name);
  const local=readFileSync(path);
  const body=index?local:git(dir,'cat-file','blob',pin+':'+name);
  if(index) check(Object.hasOwn(index,name) && index[name]===digest(local),'Source index mismatch: '+name);
  const raw=new TextDecoder('utf-8',{fatal:true});
  const normalize=bytes=>raw.decode(bytes).replaceAll('\r\n','\n');
  const content=normalize(body);
  check(!content.includes('\0') && normalize(local)===content,'Checkout differs from selected version: '+file);
  return {content,sha256:digest(body)};
}
// scan.py hashes the sorted file → digest map. Read only the manifest and
// referenced files, without compressed analysis records or database metadata.
function readIndex(path,pin) {
  const manifest=readDocument(join(path,'manifest.json'));
  check(manifest.format==='invaria-index/1' && manifest.snapshot===pin && manifest.files,'Source index version mismatch');
  const keys=Object.keys(manifest.files).sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)));
  const canonical='{'+keys.map(key=>JSON.stringify(key)+':'+JSON.stringify(manifest.files[key])).join(',')+'}';
  check(digest(canonical)===pin,'Source index checksum mismatch');
  return manifest.files;
}
export function extractAtlas(input, repoPath, indexPath) {
  const g=normalizeGraph(input);
  const dir=realpathSync(repoPath);
  const index=indexPath?readIndex(indexPath,g.pin):null;
  if(!index) check(existsSync(join(dir,'.git')) && git(dir,'rev-parse','HEAD').toString().trim()===g.pin, 'Checkout does not match '+g.pin);
  const files = new Map(), samples = new Map(), source = new Map();
  for (const r of atlasRefs(g)) {
    if (!files.has(r.file)) {
      const record=readPinnedSource(dir,g.pin,r.file,index);
      const lines=record.content.split('\n');
      source.set(r.file,lines);
      files.set(r.file,{sha256:record.sha256,lines:lines.length-(lines.at(-1)===''?1:0)});
    }
    const lines=source.get(r.file);
    check(r.end<=files.get(r.file).lines,'Excerpt outside file at '+r.id);
    samples.set(r.id,lines.slice(r.start-1,r.end));
  }
  const licenses=g.licenseFile ? [g.licenseFile] : index?[]:['LICENSE','LICENSE-CODE','LICENSE.md','COPYING'];
  const licenseFile=licenses.find(f=> {
    try { return statSync(join(dir,f)).isFile(); } catch { return false; }
  });
  if(g.licenseFile) check(licenseFile,'Expected license file '+g.licenseFile);
  const license=licenseFile ? {file:licenseFile,...readPinnedSource(dir,g.pin,licenseFile,index)} : null;
  const payload={schema:'invaria-atlas/1',id:g.id,pin:g.pin,sourceHash:checksum(input),
    files:Object.fromEntries(files),samples:Object.fromEntries(samples),license,...(index?{source:'index'}:{})};
  const snapshot={...payload,checksum:checksum(payload)};
  hydrateAtlas(input,snapshot);
  return snapshot;
}
export function hydrateAtlas(input,snapshot) {
  const g=normalizeGraph(input);
  const {checksum:hash,...record}=snapshot;
  const {samples,files,license}=record;
  check(record.schema==='invaria-atlas/1' && record.id===g.id && record.pin===g.pin && record.sourceHash===checksum(input), 'Outdated atlas snapshot for '+g.id);
  check(hash===checksum(record), 'Atlas checksum mismatch '+g.id);
  const refs=atlasRefs(g);
  check(Object.keys(samples).length===refs.length,'Missing or unexpected excerpt in '+g.id);
  if(license) {
    atlasPath(license.file);
    check(text(license.content),'Invalid license in '+g.id);
  }
  const seen=new Map();
  for (const r of refs) {
    const sample=samples[r.id];
    check(Object.hasOwn(samples,r.id) && Array.isArray(sample) && sample.length===r.end-r.start+1 &&
      sample.every(s=>typeof s==='string' && !s.includes('\n')) &&
      sample[r.line-r.start].includes(r.match) && Object.hasOwn(files,r.file) && files[r.file].lines>=r.end &&
      /^[a-f0-9]{64}$/.test(files[r.file].sha256),
      'Source mismatch '+g.id+'@'+r.id+' '+r.file+':'+r.line);
    for (const [pos,line] of sample.entries()) {
      const key=r.file+':'+(r.start+pos);
      check(!seen.has(key)||seen.get(key)===line,'Inconsistent source at '+key);
      seen.set(key,line);
    }
    for (const d of r.deps||[]) if(d.symbol) {
      const rows=d.line!=null ? [sample[d.line-r.start]] : sample;
      check(rows.some(row=>row.includes(d.symbol)), 'Unmatched dependency '+d.symbol+' at '+r.id);
    }
    r.lines=sample;
  }
  return {...g,license,files,indexed:record.source==='index',metrics:atlasMetrics(g)};
}

export function atlasMetrics(g) {
  const refs=atlasRefs(g), deps=refs.flatMap(r=>r.deps||[]);
  const covered=new Set(), locations=new Set();
  const links=new Map(refs.map(r=>[r.id,(r.deps||[]).filter(d=>d.to).map(d=>d.to)]));
  const first=g.nodes.map(n=>n.refs[0].end-n.refs[0].start+1).sort((a,b)=>a-b);
  for(const row of refs) for(let i=row.start;i<=row.end;i++) locations.add(row.file+':'+i);
  for(const run of g.scenarios) for(let i=1;i<run.walk.length;i++) covered.add(run.walk[i-1]+'>'+run.walk[i]);
  const depths = [...links.keys()].map(id=> {
    let next = new Set([id]), depth=-1;
    const seen=new Set();
    while(next.size) {
      depth++;
      for(const item of next) seen.add(item);
      next=new Set([...next].flatMap(it=>links.get(it)).filter(t=>!seen.has(t)));
    }
    return depth;
  });
  return {nodes:g.nodes.length,edges:g.edges.length,scenarios:g.scenarios.length,representedEdges:covered.size,
    outcomes:g.nodes.filter(n=>n.terminal).length,refs:refs.length,files:new Set(refs.map(r=>r.file)).size,
    lines:locations.size,locals:deps.filter(d=>d.to).length,external:deps.filter(d=>d.external).length,
    medianFirstLines:(first[Math.floor((first.length-1)/2)]+first[Math.floor(first.length/2)])/2,
    longestFirstLines:first.at(-1),maxHops:Math.max(...depths)};
}
export function atlasCatalog(base = atlasRoot) {
  const entries=readdirSync(join(base,'vendor/atlas')).filter(file=>file.endsWith('.json')).sort();
  return entries.map(file=> {
    const id=file.slice(0,-5), {source,snapshot}=atlasFiles(id,base);
    const graph=readDocument(source);
    check(graph.id===id,'Filename must match graph id '+id);
    return hydrateAtlas(graph,readDocument(snapshot));
  }).sort((a,b)=>{
    const priority=g=>['scau','pi','harness','deepseek','redis','mysql'].indexOf(g.id.split('-')[0]);
    const rank=g=>priority(g)<0?100:priority(g);
    return rank(a)-rank(b)||a.id.localeCompare(b.id,'en');
  });
}
