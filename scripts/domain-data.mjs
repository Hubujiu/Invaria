import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {root,sha} from '../lib/repository.mjs';
import {workbenchSQL} from '../lib/workbench.mjs';
import * as positions from '../model/domain.mjs';
import * as rules from '../model/provenance.mjs';
import {quality} from '../model/quality.mjs';
import {businessFlows,stockOperations} from '../model/flow-catalog.mjs';
import {transactions,transactionReferences} from '../model/transactions.mjs';
const record=(key,zipped=false)=>{
  const path=join(root,'vendor/saleor-'+key+'.json'+(zipped?'.gz':''));
  const bytes=readFileSync(path);
  return JSON.parse(zipped?gunzipSync(bytes):bytes);
};
export const orm=record('entities',true),pg=record('postgres',true),behavior=record('behavior',true);
export const extensions={
  domain:{...positions,...rules},interfaces:record('interfaces'),quality,qualityRuns:record('quality-runs'),lintRun:record('lint'),
  businessFlows,stockOperations,branchProof:record('branches'),
  transactions,transactionReferences,lockProof:record('locks'),nameProof:record('name-proof')
};
export function visitEvidence(visit){
  function walk(x){
    if(!x||typeof x!=='object')return;
    if(typeof x.file==='string')visit(x);
    Object.values(x).forEach(walk);
  }
  walk(extensions);walk(orm.classes);walk(behavior);
  for(const e of Object.values(orm.entities))for(const field of e.fields){
    const file=orm.classes[field.owner]?.file;
    if(file&&field.line)visit({file,line:field.line});
  }
}
export function extendSnapshot(snapshot,data){
  const pack=record('sources',true);
  for(const piece of [pack,orm,pg,behavior,quality,extensions.interfaces,extensions.branchProof,extensions.lintRun,extensions.qualityRuns,extensions.lockProof,extensions.nameProof])
    if(piece.pin!==snapshot.rev)throw new Error('Unexpected evidence revision '+piece.pin);
  const verify=(path,hash)=>{
    if(!/^(?:scripts|vendor|examples)\/[\w.-]+$/.test(path)||sha(readFileSync(join(root,path),'utf8').replaceAll('\r\n','\n'))!==hash)
      throw new Error('Stale or invalid proof input '+path);
  };
  for(const proof of [extensions.nameProof,extensions.qualityRuns])for(const [name,hash] of Object.entries(proof.inputs))
    verify((name.endsWith('.py')?'scripts/':'vendor/')+name,hash);
  verify('examples/product-name.diff',extensions.nameProof.patchHash);
  verify('scripts/prove-locks.py',extensions.lockProof.runnerHash);
  for(const [path,hash] of Object.entries(extensions.lockProof.helpers))verify(path,hash);
  verify('scripts/index-behavior.py',behavior.builder);
  for(const [file,digest] of Object.entries(behavior.analyzers)){
    if(!/^[a-z_]+\.py$/.test(file)||sha(readFileSync(join(root,'skills/invaria-flow/scripts',file),'utf8').replaceAll('\r\n','\n'))!==digest)
      throw Error('Stale behavior scanner '+file);
  }
  for(const [file,digest] of Object.entries(behavior.covered))if(sha(pack.code[file])!==digest)
    throw Error('Re-index method declarations in '+file);
  for(const [key,op] of Object.entries(stockOperations)){
    const row=behavior.operations[key];
    if(row.name!==op.name||!!row.owner!==(op.kind==='entity')||row.owner&&row.owner!==op.entity)
      throw Error('Method ownership has changed '+key);
  }
  for(const flow of Object.values(businessFlows))for(const [key,op] of Object.entries(flow.operations)){
    const row=behavior.operations[key];
    if(!row||row.symbol!==op.symbol||row.file!==op.file||row.line!==op.line||op.role!==stockOperations[key].kind||
       op.guards.length!==row.guards.length||op.guards.some(g=>!row.guards.some(r=>['kind','scope','line','end'].every(k=>g[k]===r[k]))))
      throw Error('Check operation ownership or scope '+flow.id+'/'+key);
  }
  for(const graph of Object.values(businessFlows))for(const n of graph.nodes){
    for(const {entity,fields} of n.entities||[])for(const f of fields){
      if(!orm.entities[entity]?.fields.some(field=>field.name===f))throw Error('Invalid branch attribute '+n.id+' '+entity+'.'+f);
    }
  }
  const probe=extensions.branchProof;
  verify(probe.runner,probe.runnerHash);
  for(const [file,hash] of Object.entries(probe.helpers))verify(file,hash);
  for(const [file,hash] of Object.entries(probe.inputs))if(sha(pack.code[file])!==hash)throw Error('Stale branch evidence '+file);
  if(!probe.ok||probe.cases.length!==businessFlows.checkout.scenarios.length)throw Error('Incomplete branch experiment');
  for(const scenario of businessFlows.checkout.scenarios){
    const row=probe.cases.find(item=>item.id===scenario.proof);
    if(!row?.ok||row.branch!==scenario.branch||row.path!==scenario.path||
       !!row.allocation!==scenario.walk.includes('allocate')||row.response.order!==scenario.walk.includes('orderResult'))
      throw Error('Branch evidence does not match '+scenario.id);
  }
  const lint=extensions.lintRun;
  verify('scripts/prove-lint.py',lint.runnerHash);
  for(const [path,hash] of Object.entries(lint.inputs))if(sha(pack.code[path])!==hash)
    throw new Error('Stale Ruff configuration '+path);
  const scanned=new Set(snapshot.files.filter(name=>/\.pyi?$/.test(name)&&!/^(\.semgrep|vendored)\//.test(name)).sort());
  if(scanned.size!==lint.fileCount||sha([...scanned].join('\n'))!==lint.scopeHash||
     ![...lint.issues.map(v=>v.path),...lint.unformatted].every(name=>scanned.has(name)))
    throw new Error('Stale Ruff file list');
  const config=pack.code['pyproject.toml'].split('\n');
  for(const row of lint.ignored)if(!config[row.line-1]?.includes('"'+row.code+'"')||lint.enabled[row.code])
    throw new Error('Stale Ruff exclusion '+row.code);
  data.lintSteps=Object.keys(data.project.steps).filter(id=>scanned.has(data.project.steps[id].file));
  const queryHash=sha(Object.keys(pg.tables).sort().map(t=>workbenchSQL('postgres',t)).join('\n'));
  if(queryHash!==pg.queryHash)throw new Error('Rebuild schema after modifying PostgreSQL queries');
  Object.assign(data,extensions);
  const extra={code:{},orm,pg,behavior};
  const lines=new Map();
  for(const [file,source] of Object.entries(pack.code)){
    const index=snapshot.files.indexOf(file);
    if(index<0)throw new Error('No git file '+file);
    lines.set(file,source.split('\n'));
    if(snapshot.code[file]!==source)extra.code[file]=source;
  }
  visitEvidence(({file,line,match})=>{
    if(!pack.code[file]||line&&(!lines.get(file)?.[line-1]?.includes(match||'')))
      throw new Error('Re-index source '+file+'#L'+line+' '+(match||''));
  });
  for(const c of data.project.chains)for(const id of c.steps){
    if(!positions.fieldLinks[id]?.length||!quality.chains[c.id]?.steps[id])throw new Error('Missing evidence '+c.id+'.'+id);
    for(const {entity,fields} of positions.fieldLinks[id])for(const name of fields){
      if(!orm.entities[entity]?.fields.some(f=>f.name===name))throw new Error('Missing field '+id+' '+entity+'.'+name);
    }
  }
  for(const key of Object.values(rules.paramLinks).flatMap(x=>Object.values(x))){
    const [name,field]=key.split('.');
    if(!orm.entities[name]?.fields.some(f=>f.name===field))throw new Error('Missing parameter '+key);
  }
  return extra;
}
