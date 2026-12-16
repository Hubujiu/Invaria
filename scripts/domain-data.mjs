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
  businessFlows,stockOperations,branchProof:record('branches'),checkoutExits:record('checkout-exits'),
  orderingProof:record('ordering'),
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
// Match the business walk to actual events, not just the final HTTP result.
// For a pure preorder allocate_stocks is entered but no Allocation is created.
// A mixed checkout may even insert Allocation and subsequently roll it back.
export function verifyCheckoutProofs(graph,stock,exits){
  const byId=new Map();
  for(const report of [stock,exits]){
    if(!report.ok||['pin','engine','django','migrations','endpoint','request'].some(field=>!report[field]||report[field]!==stock[field]))
      throw Error('Incompatible checkout experiment '+report.runner);
    for(const row of report.cases){
      if(!row.ok||byId.has(row.id))throw Error('Invalid or duplicate checkout request '+row.id);
      const family=report===stock?'stock':row.entry?'entry':row.quotaCheck?'preorder':'payment';
      byId.set(row.id,{row,family});
    }
  }
  const events={allocate:'allocateStocks',writeAllocation:'insertAllocation',writePreorder:'insertPreorder',
    short:'allocationFailed',earlyShort:'precheckFailed',earlyQuota:'quotaFailed',quotaShort:'quotaRejected',
    inactive:'deactivatePayment',waitAction:'requireAction',refundPending:'refundOngoing',concurrent:'lookupOrder'};
  for(const {id,proof,path,branch,family,walk,focus} of graph.scenarios){
    const entry=byId.get(proof),r=entry?.row;
    if(!r||proof!==id||r.path!==path||r.branch!==branch||entry.family!==family||!walk.includes(focus)||
       r.trace[0]!== (r.entry?'entry':path)||r.trace.at(-1)!=='response'||r.response.status!==200||
       r.response.order!==(walk.includes('orderResult')||walk.includes('already'))||
       r.after.orderCount!==Number(r.entry?r.entry.orderFound:r.response.order)||
       (r.entry&&(path||walk.includes('paymentChoice')||walk.includes('checkoutCheck')!==r.entry.checkoutFound||
         walk.includes('invalid')!==!!r.response.errors.length))||
       r.response.confirmationNeeded!==walk.includes('waitAction')||
       !!r.response.errors.length!==r.trace.includes('graphqlErrors')||
       Object.entries(events).some(([vertex,event])=>walk.includes(vertex)!==r.trace.includes(event)))
      throw Error('Branch evidence does not match '+id);
    byId.delete(proof);
  }
  if(byId.size)throw Error('Unmapped checkout request '+byId.keys().next().value);
}
export function verifyBehaviorScanners(files,{stats,analyzers}){
  // The pinned Git file list determines required inputs. A manifest cannot
  // silently omit a stale digest, or supply another path for the build to read.
  const sources=files.filter(file=>file.endsWith('.py')||file.endsWith('.java'));
  const required=['scan.py','python_index.py','schema_index.py','lookup.py'];
  if(sources.some(file=>file.endsWith('.java')))
    required.push('java_index.py','syntax_tree.py','requirements-universal.txt');
  if(stats.files!==sources.length||!analyzers||Object.keys(analyzers).length!==required.length)
    throw Error('Incomplete or unexpected behavior scanner inputs');
  for(const file of required){
    const path=join(root,'skills/invaria-flow',file.endsWith('.py')?'scripts':'',file);
    if(sha(readFileSync(path,'utf8').replaceAll('\r\n','\n'))!==analyzers[file])
      throw Error('Stale behavior scanner '+file);
  }
}
export function extendSnapshot(snapshot,data){
  const pack=record('sources',true);
  for(const piece of [pack,orm,pg,behavior,quality,extensions.interfaces,extensions.branchProof,extensions.checkoutExits,
    extensions.orderingProof,extensions.lintRun,extensions.qualityRuns,extensions.lockProof,extensions.nameProof])
    if(piece.pin!==snapshot.rev)throw new Error('Unexpected evidence revision '+piece.pin);
  const verify=(path,hash)=>{
    if(!/^(?:scripts|vendor|examples)\/[\w.-]+$/.test(path)||sha(readFileSync(join(root,path),'utf8').replaceAll('\r\n','\n'))!==hash)
      throw new Error('Stale or invalid proof input '+path);
  };
  for(const proof of [extensions.nameProof,extensions.qualityRuns])for(const [name,hash] of Object.entries(proof.inputs))
    verify((name.endsWith('.py')?'scripts/':'vendor/')+name,hash);
  for(const [path,hash] of Object.entries(extensions.orderingProof.inputs))verify(path,hash);
  for(const [condition,trials] of Object.entries(extensions.orderingProof.cases)){
    if(trials.some(t=>!extensions.qualityRuns.cases[t.id]?.items.some(s=>s.node===t.node)))
      throw Error('Unrecognized test selector in '+condition);
  }
  verify('examples/product-name.diff',extensions.nameProof.patchHash);
  verify('scripts/prove-locks.py',extensions.lockProof.runnerHash);
  for(const [path,hash] of Object.entries(extensions.lockProof.helpers))verify(path,hash);
  verify('scripts/index-behavior.py',behavior.builder);
  verifyBehaviorScanners(snapshot.files,behavior);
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
  for(const probe of [extensions.branchProof,extensions.checkoutExits]){
    verify(probe.runner,probe.runnerHash);
    for(const [file,hash] of Object.entries(probe.helpers))verify(file,hash);
    for(const [file,hash] of Object.entries(probe.inputs))if(sha(pack.code[file])!==hash)throw Error('Stale branch evidence '+file);
  }
  verifyCheckoutProofs(businessFlows.checkout,extensions.branchProof,extensions.checkoutExits);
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
