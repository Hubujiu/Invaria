import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {execFileSync, spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const cli=fileURLToPath(new URL('../skills/invaria-flow/scripts/analyze.py',import.meta.url));
const check=(name,run)=>test(name,{skip:!python&&'需要 Python 3.12'},run);
const row='ledger.py::read_receipt';
const read=path=>JSON.parse(readFileSync(path,'utf8'));

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'invaria-roots-')),repo=join(dir,'source');
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  mkdirSync(repo);
  const write=(file,text)=>writeFileSync(join(repo,file),text);
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath='+join(dir,'absent'),'-c','core.autocrlf=false',
    '-c','user.name=Invaria','-c','user.email=test@invaria.invalid','-c','commit.gpgSign=false',...args],
    {cwd:repo,encoding:'utf8',stdio:'pipe',timeout:10000,windowsHide:true}).trim();
  const commit=name=>{git('add','--all');git('commit','-qm',name);};
  function run(name,args=[],status=0,verify=false) {
    const out=join(dir,name);
    const result=spawnSync(python,['-B','-X','utf8',cli,repo,'--engine','native',...args,verify?'--verify':'--out',out],
      {cwd:dir,encoding:'utf8',windowsHide:true,timeout:30000});
    if(result.error)throw result.error;
    assert.equal(result.status,status,args.join(' ')+' '+result.stderr);
    if(status)return result.stderr;
    return {data:read(join(out,'analysis.json')),labels:read(join(out,'labels.template.json')),
      manifest:read(join(out,'manifest.json'))};
  }
  return {repo,dir,write,git,commit,run};
}
const sales=name=>`import graphene
from ledger import read_receipt

class Sales(graphene.ObjectType):
    receipt = graphene.Field(graphene.String, name="${name}", resolver=read_receipt)

schema = graphene.Schema(query=Sales)
`;
const ledger=value=>`def read_receipt(root, info):
    return "${value}"

raise RuntimeError("the analyzer must never import this module")
`;
const contract=['--graphql-schema','public.graphql'];

check('a contract and a code field remain separate and cannot alter HTTP, selected roots or calls',t=>{
  const {dir,write,run}=fixture(t);
  write('ledger.py',ledger('SAVED'));
  write('receipts.py',sales('receipt'));
  write('desk.py',`from fastapi import FastAPI
app = FastAPI()

@app.get("/ping")
def ping():
    return "OK"
`);
  write('public.graphql','type Query { receipt: String }\n');
  const original=run('auto');
  assert.equal(original.data.graphqlFields.length,1);
  assert.equal(original.data.graphqlFields[0].id,'query.receipt');
  assert(!Object.hasOwn(original.data.sources,'public.graphql'));
  const {data,labels,manifest}=run('both',[...contract,'--strict']);
  for(const key of ['functions','modules','entries','entrySummary','architecture','diagnostics','findings','skipped']){
    assert.deepEqual(data[key],original.data[key],key);
  }
  assert.equal(data.scope.graphqlSchema,'public.graphql');
  assert.equal(data.entrySummary.declarations,1);
  assert.ok(manifest.tools['facts_graphene.py']&&manifest.tools['facts_graphql_sdl.py']);
  const [code,sdl]=data.graphqlFields;
  assert.deepEqual([code.origin,code.role,code.target],['graphene','resolver',row]);
  assert.deepEqual([sdl.origin,sdl.role,sdl.target],['sdl','unresolved','']);
  assert.notEqual(code.id,sdl.id);
  for(const r of [code,sdl]){
    assert.equal(r.name,'receipt');
    assert.match(r.id,/^query\.receipt~[0-9a-f]{16}$/);
    for(const where of [r,r.schema,...r.evidence]){
      assert.equal(typeof data.excerpts[where.file][where.line],'string');
    }
    assert.equal(labels.modules[r.file].hash,data.sources[r.file]);
    assert(!data.modules.some(m=>m.id===r.file));
  }
  const chosen=run('selected',['--entry',row,...contract]).data;
  assert.deepEqual(chosen.entries.map(r=>r.id),[row]);
  assert.equal(chosen.entrySummary.mode,'selected');
  assert.deepEqual(chosen.graphqlFields,data.graphqlFields);
  assert(!Object.hasOwn(run('http',['--include','desk.py']).data,'graphqlFields'));

  const file=join(dir,'local.json');
  writeFileSync(file,JSON.stringify({schema:labels.schema,modules:{
    'receipts.py':{...labels.modules['receipts.py'],title:'收据'},
    'public.graphql':{...labels.modules['public.graphql'],title:'对外契约'}
  }}));
  const named=run('translated',[...contract,'--labels',file]).data;
  assert.deepEqual(named.graphqlFields,[{...code,moduleTitle:'收据'},{...sdl,moduleTitle:'对外契约'}]);
  assert.deepEqual(named.modules,data.modules);
  assert.deepEqual(named.functions,data.functions);
  write('receipts.py',sales('receiptEntry'));
  assert.match(run('reject',[...contract,'--labels',file],1),/Stale translation: receipts.py/);
});

check('focused PR distinguishes a renamed field, changed handler and new contract without invented direct edits',t=>{
  const {run,write,git,commit}=fixture(t);
  git('init','-q');
  write('receipts.py',sales('receipt'));
  write('ledger.py',ledger('SAVED'));
  commit('initial');
  write('receipts.py',sales('receiptLatest'));
  commit('change declaration only');
  write('ledger.py',ledger('CANCELLED'));
  commit('change function only');
  write('public.graphql','type Query { receiptLatest: String }\n');
  commit('new contract');
  write('public.graphql','invalid uncommitted edits\n');
  const compare=(base,head)=>['--base',base,'--head',head,'--focus-pr'];
  const {data:declaration,labels}=run('declaration',compare('HEAD~3','HEAD~2'));
  assert.deepEqual(declaration.pr.direct,[]);
  assert.deepEqual(declaration.functions,[]);
  assert.deepEqual(declaration.modules,[]);
  assert.deepEqual(declaration.pr.unmapped.map(r=>[r.side,r.line]),[['before',5],['after',5]]);
  const [field]=declaration.graphqlFields;
  assert.deepEqual([field.name,field.target,field.outside],['receiptLatest',row,true]);
  assert.equal(labels.modules['receipts.py'].hash,declaration.sources['receipts.py']);
  assert.match(declaration.beforeExcerpts['receipts.py']['5'],/name="receipt"/);
  assert.match(declaration.excerpts['receipts.py']['5'],/name="receiptLatest"/);

  const changed=run('handler',compare('HEAD~2','HEAD~1')).data;
  assert.deepEqual(changed.pr.direct.map(d=>d.id),[row]);
  assert.deepEqual(changed.graphqlFields.map(r=>r.target),[row]);
  assert(!changed.graphqlFields[0].outside);
  assert(!changed.pr.direct[0].entryPaths);
  const opts=[...compare('HEAD~1','HEAD'),...contract];
  const added=run('contract',opts).data;
  assert.deepEqual(added.graphqlFields.map(r=>r.origin),['sdl']);
  assert.deepEqual(added.pr.direct,[]);
  assert.equal(added.pr.summary.unsupportedFiles,0);
  assert(!Object.hasOwn(added.beforeSources,'public.graphql'));
  assert.equal(added.excerpts['public.graphql']['1'],'type Query { receiptLatest: String }');
  run('contract',opts,0,true);
  const scoped=run('scoped',[...opts,'--include','*.graphql']).data;
  assert.equal(scoped.pr.summary.unsupportedFiles,0);
  assert.deepEqual(scoped.functions,[]);
  assert.deepEqual(scoped.graphqlFields.map(r=>r.name),['receiptLatest']);
});

check('only an explicitly selected in-scope SDL file can define a standalone report',t=>{
  const {dir,repo,run,write}=fixture(t);
  write('public.graphql','type Query { receipt: String }\n');
  write('client.gql','query GetReceipt { receipt }\n');
  write('broken.graphqls','type Query { receipt: }\n');
  const {data,manifest}=run('only',[...contract,'--facts-only']);
  assert.deepEqual(Object.keys(data.sources),['public.graphql']);
  assert.deepEqual(manifest.inputs,data.sources);
  assert.deepEqual([data.functions,data.modules,data.entries],[[],[],[]]);
  assert.equal(data.graphqlFields[0].role,'unresolved');
  assert(!data.excerpts);
  const invalid=[[],[...contract,...contract],[...contract,'--include','*.py'],[...contract,'--exclude','public.*']];
  for(const value of ['../public.graphql','nested/../public.graphql','missing.gql','client.gql','broken.graphqls',
    join(repo,'public.graphql'),'','public.*','./public.graphql','web.py']){
    invalid.push(['--graphql-schema',value]);
  }
  const other=join(dir,'external.graphql');
  writeFileSync(other,'type Query { outside: Int }\n');
  try {
    symlinkSync(other,join(repo,'linked.graphql'));
    invalid.push(['--graphql-schema','linked.graphql']);
  } catch(error){if(error.code!=='EPERM')throw error;}
  for(const args of invalid)assert.match(run('invalid',args,1),/analysis failed/);
});

check('focus matches multiline field names and resolver arguments, never a shared import or schema site',t=>{
  const {run,write,git,commit}=fixture(t);
  git('init','-q');
  write('ledger.py','def saved(root, info): return "SAVED"\ndef sent(root, info): return "SENT"\n');
  function version(name,target,comment=''){
    write('schema.py',`import graphene${comment}
from ledger import saved, sent

class Shop(graphene.ObjectType):
    receipt = graphene.Field(
        graphene.String,
        name="${name}",
        resolver=${target},
    )
    unrelated = graphene.String()

schema = graphene.Schema(query=Shop)${comment}
`);
    commit(name+' '+target+comment);
  }
  version('receipt','saved');
  version('invoice','saved');
  version('invoice','sent');
  version('invoice','sent','  # shared metadata');
  const change=(name,base,head)=>run(name,['--base',base,'--head',head,'--focus-pr']).data;
  for(const [name,base,head,fn,line,basis] of [
    ['rename','HEAD~3','HEAD~2','saved',7,'public-name'],
    ['redirect','HEAD~2','HEAD~1','sent',8,'resolver-argument']
  ]){
    const data=change(name,base,head);
    assert.deepEqual(data.pr.direct,[]);
    assert.deepEqual(data.functions,[]);
    assert.deepEqual(data.graphqlFields.map(r=>r.name),['invoice']);
    const [field]=data.graphqlFields;
    assert.deepEqual([field.line,field.target,field.outside],[5,'ledger.py::'+fn,true]);
    assert(field.evidence.some(e=>e.kind===basis&&e.file==='schema.py'&&e.line===line));
    assert(data.pr.unmapped.some(r=>r.side==='after'&&r.line===line));
  }
  assert(!Object.hasOwn(change('shared','HEAD~1','HEAD'),'graphqlFields'));
});
