import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { catalog, execute } from '../src/commands.mjs'
import { hash } from '../src/util.mjs'
import { fixture, project, run } from './helpers.mjs'

function workspace(t,files={}) {
  const {root,git,put} = fixture(t,files)
  const state = fixture(t).root, trust = fixture(t)
  const call = (name,args={})=>execute(catalog.find(t=>t.name===name),{state,...args},root)
  const policy = join(trust.root,'policy.json')
  function pin(raw) { trust.put('policy.json',JSON.stringify(raw)); fs.chmodSync(policy,0o600) }
  function issue(name,role,principals) {
    const {publicKey,privateKey} = generateKeyPairSync('ed25519')
    principals[name] = {role,publicKey:publicKey.export({format:'der',type:'spki'}).toString('base64')}
    const key=join(trust.root,name)
    fs.writeFileSync(key,privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600})
    return key
  }
  const invoke = (...args)=>run(['src/cli.mjs',...args,'--root',root,'--state',state])
  return {root,state,policy,call,pin,put,git,issue,invoke}
}

const file='application/orders/overwrite.ts'
const injection="import { stock } from '../ledger/index.ts'\nexport function update(x:string) { stock.set(x,0) }"
const input = {[file]:injection,'application/ledger/index.ts':'export const stock = new Map()',
  'application/owner/index.ts':'export const ok = true'}
const orderRule = {from:'application/orders/**',to:'application/ledger/**'}

async function pilot(t) {
  const w = workspace(t,input)
  const principals={}
  const author=w.issue('writer','both',principals), reviewer=w.issue('reviewer','reviewer',principals)
  const policy={schema:4,principals,domain:'application/**',forbidImports:{boundary:orderRule},
    modules:{orders:'application/orders',owner:'application/owner',ledger:'application/ledger'},
    entities:{stock:{binding:'application/ledger/index.ts#stock',owner:'owner'}},
    rules:[{id:'ownership',kind:'ownerWrite',entity:'stock'}]}
  w.pin(policy)
  const {view}=await w.call('sync',{policy:w.policy})
  const {items,total}=await w.call('queue',{view})
  assert.equal(total,1)
  const {template}=await w.call('task',{id:items[0].id,view})
  const claim={...template,condition:'if update is called',reason:'Map mutation at an imported binding'}
  const request={batch:[claim],request:'initial','expect-view':view,key:author}
  const review=({view,receipt},kind='approve')=>({id:receipt.ids[0],key:reviewer,
    'expect-view':view,request:kind,reason:'I checked the import and mutation'})
  return {...w,request,review,claim,policyData:policy}
}

test('full tree defaults, no followed links, disposition and the old reader remain distinct',async t=>{
  const w=workspace(t,{'app.mjs':'export const x = 1','.build/job.ts':'export enum Mode { First }',
    '.env.local':'never cache me','assets/a.bin':Buffer.from([0,1]),'docs/a.md':'read me','lib/main.go':'package main'})
  const outside=fixture(t,{'x':'outside text'})
  fs.symlinkSync(join(outside.root,'x'),join(w.root,'symlink'))
  const f=await w.call('files')
  assert.equal(f.total,7)
  assert.deepEqual(f.roots,['.'])
  assert.equal((await w.call('read',{file:'docs/a.md',view:f.view})).source,'read me')
  const folders=await w.call('directories',{limit:2})
  assert.equal(folders.total,4)
  assert.equal(folders.nextOffset,2)
  for (const file of ['symlink','.env.local','assets/a.bin']) await assert.rejects(w.call('read',{file}),{code:'INVALID_CITATION'})
  const coverage=await w.call('coverage')
  assert.equal(coverage.parsedFiles,2)
  assert.equal(coverage.semantics.completion,'open')
  const db=fs.readFileSync(join(w.state,'index.sqlite'))
  assert(!db.includes('never cache me') && !db.includes('outside text'))
  assert.equal((await w.call('check')).truth,'UNKNOWN')
  assert.equal(w.invoke('check','--src','app.mjs').status,2)
  await assert.rejects(w.call('sync',{state:join(w.root,'private')}),{code:'INVALID_CACHE'})
})

test('Git mode, untracked code, deletions and package boundaries stay visible',async t=>{
  const w=workspace(t,{'base.py':'from . import x\n','a/worker.mjs':'export function job(){}','.gitignore':'ignored/'})
  w.git('init','-q')
  w.git('add','.')
  w.git('commit','-qm','first')
  const state=fixture(t).root
  const git=await w.call('sync',{state,ref:'HEAD'})
  assert.equal(git.files,3)
  w.put('nested/.hidden.ts','let x = true')
  w.put('ignored/new.js','ignored')
  fs.unlinkSync(join(w.root,'base.py'))
  const now=await w.call('files')
  assert.equal(now.items.find(r=>r.file==='base.py').state,'deleted')
  assert(now.items.some(r=>r.file==='nested/.hidden.ts'))
  assert((await w.call('coverage')).ignored.some(t=>t.path==='ignored/'))
  assert.equal((await w.call('sync',{state,ref:'HEAD'})).parsed,0)
  const out=fixture(t,{'worker.mjs':'export const secret = 0'})
  fs.renameSync(join(w.root,'a'),join(w.root,'moved'))
  fs.symlinkSync(out.root,join(w.root,'a'))
  const next=await w.call('files')
  assert.equal(next.items.find(r=>r.file==='a/worker.mjs').state,'unreadable')
  assert.equal((await w.call('search',{query:'secret'})).total,0)
})

test('UTF-8/UTF-16 spans for declarations, typed parameters, decorators, CRLF and re-exports',async t=>{
  const src="/*😀*/ export class A { @tag run(输入:string) { return helper(输入) } }\r\n"
  const w=workspace(t,{'a.ts':src,'b.mjs':"export { A } from './a.ts'",'lib.py':'from .dep import run\r\n',
    'dep.py':'def run(): pass','t.d.ts':"declare type Example<T> = import('./a.ts').A<T>"})
  const {view,items:[s]}=await w.call('find',{names:['run'],owner:'A'})
  assert.equal(s.file,'a.ts')
  for (const part of ['signature','body','full']) {
    const q=await w.call('inspect',{id:s.id,view,part,anchors:true})
    assert.equal(Buffer.from(src).subarray(...q.bytes).toString(),q.source)
    assert.equal(hash(q.source),q.digest)
    for (const a of q.anchors) assert.equal(hash(Buffer.from(src).subarray(...a.bytes)),a.digest)
    assert.deepEqual(q.anchors.map(a=>a.role).sort(),['arguments','call','decorator','parameters'])
  }
  const page=await w.call('anchors',{file:'a.ts',role:'call'})
  assert.equal(page.items[0].source,'helper(输入)')
  assert.equal((await w.call('find',{names:['Example']})).items[0].kind,'type')
  const link=await w.call('graph',{from:'b.mjs',to:'a.ts'})
  assert.equal(link.edges[0].kind,'reexport')
  assert.equal((await w.call('graph',{from:'lib.py',to:'dep.py'})).pathTruth,'TRUE')
  assert.equal((await w.call('graph',{from:'dep.py',to:'lib.py'})).pathTruth,'UNKNOWN')
  assert((await w.call('graph',{limit:1})).truncated)
  w.put('a.ts','function x(')
  assert.equal((await w.call('sync')).gaps.syntax,1)
  await assert.rejects(w.call('inspect',{view,id:s.id}),{code:'VIEW_CHANGED'})
})

test('check is three-valued, only a trusted rule can produce a verdict',async t=>{
  const w=workspace(t,{'src/a.ts':"import '../lib/index'",'lib/index.ts':'export const x=1'})
  const trusted={schema:4,forbidImports:{noPrivate:{from:'src/**',to:'lib/**'}}}
  w.put('invaria.json',JSON.stringify(trusted))
  assert.equal(w.invoke('check').status,3)
  assert.equal(w.invoke('check','--policy',join(w.root,'invaria.json')).status,2)
  w.pin(trusted)
  assert.equal(w.invoke('check','--policy',w.policy).status,1)
  w.put('lib/index.js','export const v=3')
  assert.equal(w.invoke('check').status,3)
  w.put('src/a.ts','export const x=3')
  assert.equal(w.invoke('check').status,0)
  w.pin({...trusted,requiredVariants:['default','mobile']})
  assert.equal(w.invoke('check').status,3)
  w.pin({...trusted,rules:[{id:'foo',kind:'naturalLanguage',entity:'x'}]})
  assert.equal(w.invoke('check').status,2)
})

test('independent signed fact lifecycle, atomic validation and separate per-rule evidence',async t=>{
  const {call,request,review,claim,put}=await pilot(t)
  const bad=structuredClone(request)
  bad.batch[0].evidence[0].bytes[1]++
  await assert.rejects(call('claim submit',bad),{code:'INVALID_EVIDENCE'})
  assert.equal((await call('claim list')).items.length,0)
  const submission=await call('claim submit',request)
  const again=await call('claim submit',request)
  assert.equal(again.replayed,true)
  assert.equal(again.view,submission.view)
  const check=()=>call('check').then(r=>r.rules.map(t=>t.truth))
  assert.deepEqual(await check(),['FALSE','UNKNOWN'])
  assert(!(await call('graph')).edges.some(e=>e.kind==='write'))
  const decision=review(submission)
  await assert.rejects(call('claim approve',{...decision,key:request.key}),{code:'SELF_REVIEW'})
  await assert.rejects(call('claim approve',{...decision,'expect-view':request['expect-view']}),{code:'VIEW_CHANGED'})
  const active=await call('claim approve',decision)
  assert.deepEqual(await check(),['FALSE','FALSE'])
  const graph=await call('graph',{view:active.view,from:'symbol:'+claim.subject,to:'symbol:'+claim.target})
  const md=await call('export',{format:'md',view:active.view})
  assert.equal(graph.pathTruth,'TRUE')
  assert(md.includes(graph.edges[0].id) && md.includes(decision.id))
  const coverage=await call('coverage')
  assert.equal(coverage.semantics.directWriteQuestions.confirmed,1)
  put(file,'// new line\n'+injection)
  await call('sync')
  const status=async()=>(await call('claim show',{id:decision.id})).items[0]
  assert.equal((await status()).evidence[0].span[0],3)
  assert.equal((await status()).active,true)
  put('other.ts','const stock = 1')
  await call('sync')
  assert.equal((await status()).active,false)
  assert((await status()).reasons.includes('name:stock'))
  assert.deepEqual(await check(),['FALSE','UNKNOWN'])
  assert.deepEqual((await status()).history.map(r=>r.kind),['submit','approve','relocated','stale'])
})

test('concurrent approval cannot both commit and corrupt history never yields a gate',async t=>{
  const w=await pilot(t)
  const submission=await w.call('claim submit',w.request)
  const {key,id,reason}=w.review(submission)
  const vote=request=>promisify(execFile)(process.execPath,['src/cli.mjs','claim','approve',id,'--root',w.root,'--state',w.state,
    '--expect-view',submission.view,'--request',request,'--key',key,'--reason',reason],{cwd:project})
  const outcomes=await Promise.allSettled([vote('one'),vote('two')])
  assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,1)
  assert.equal(JSON.parse(outcomes.find(o=>o.status==='rejected').reason.stderr).error.code,'VIEW_CHANGED')
  const db=new DatabaseSync(join(w.state,'index.sqlite'))
  db.exec("UPDATE events SET payload='{}' WHERE kind='approve'")
  db.close()
  assert.equal(w.invoke('check').status,2)
  await assert.rejects(w.call('graph'),{code:'INVALID_HISTORY'})
})

test('changes before approval retract pending evidence, permission rollback cannot resurrect it',async t=>{
  const w=await pilot(t)
  const pending=await w.call('claim submit',w.request)
  w.put(file,injection.replace('x,0','x,2'))
  await assert.rejects(w.call('claim approve',w.review(pending)),{code:'VIEW_CHANGED'})
  assert.equal((await w.call('claim list')).items[0].applicability,'stale')
  w.put(file,injection)
  const sync=await w.call('sync')
  assert.equal((await w.call('queue')).items[0].status,'open')
  const more=await w.call('claim submit',{...w.request,request:'again','expect-view':sync.view})
  await w.call('claim approve',w.review(more))
  w.pin({...w.policyData,principals:{}})
  await assert.rejects(w.call('graph'),{code:'POLICY_CHANGED'})
  await w.call('sync')
  w.pin(w.policyData)
  await w.call('sync')
  assert((await w.call('claim list')).items.every(r=>!r.active))
})

test('a generic method and a generic call locate value parameters, not parentheses in a type',async t=>{
  const text = "interface Handler { run<T>(cb: (n:number)=>T): T }\n"+
    "const value = use<(n:number) => string>(input)"
  const w = workspace(t,{'a.ts':text})
  const anchors = await w.call('anchors',{file:'a.ts',limit:50})
  const source = role=>anchors.items.filter(a=>a.role===role).map(a=>a.source)
  assert.deepEqual(source('arguments'),['(input)'])
  assert(source('parameters').includes('(cb: (n:number)=>T)'))
})

test('two policies on the same witness retain distinct evidence and traversable edges',async t=>{
  const {pin,call,policyData,request,review} = await pilot(t)
  policyData.rules.push({...policyData.rules[0],id:'audit'})
  pin(policyData)
  const {view} = await call('sync')
  const tasks = await call('queue',{view})
  assert.equal(tasks.total,2)
  const batch=[]
  for (const {id} of tasks.items) {
    const {template}=await call('task',{id,view})
    batch.push({...template,reason:'Mutates the imported stock',condition:'On update'})
  }
  const submitted = await call('claim submit',{...request,batch,'expect-view':view})
  let head = submitted
  for (const [i,id] of submitted.receipt.ids.entries()) {
    head=await call('claim approve',{...review(submitted),id,'expect-view':head.view,request:'r'+i})
  }
  const g=await call('graph',{view:head.view})
  const writes=g.edges.filter(e=>e.kind==='write')
  assert.deepEqual(writes.map(e=>e.claim).sort(),[...submitted.receipt.ids].sort())
  assert.equal(new Set(writes.map(e=>e.id)).size,2)
  const path=await call('graph',{from:writes[0].from,to:writes[0].to})
  assert.equal(path.edges.length,1)
  assert.deepEqual(path.path,[path.edges[0].id])
})


test('read, search and context use the same JS line coordinates as AST evidence',async t=>{
  const text = 'const a = 1\u2028export function name() { return 2 }\u2029const z = 3'
  const w=workspace(t,{'index.mjs':text})
  const {items:[hit],view}=await w.call('find',{names:['name']})
  const row=await w.call('read',{file:hit.file,line:hit.span[0],lines:1,view})
  assert.equal(row.source,'export function name() { return 2 }')
  assert.equal((await w.call('search',{query:'function name',view})).items[0].line,hit.span[0])
  assert.equal((await w.call('context',{ranges:[row.cite],view})).items[0].source,row.source)
})

test('short lookups and filtered export preserve inspectable evidence, paths and full rule results',async t=>{
  const {call,review,claim,request}=await pilot(t)
  const submitted=await call('claim submit',request)
  const {view}=await call('claim approve',review(submitted))
  const {items:[brief]}=await call('find',{names:['update'],view})
  const {items:[full]}=await call('find',{names:['update'],view,details:true})
  assert.equal(brief.id,full.id)
  assert.equal(brief.name,'update')
  assert.equal(brief.id,claim.subject)
  assert(!brief.syntax && full.syntax)
  assert.deepEqual((await call('inspect',{id:brief.id,view})).symbol,full)
  const query={from:claim.subject,to:claim.target,view}
  const report=await call('export',query)
  assert.equal(report.graph.pathTruth,'TRUE')
  assert.equal(report.graph.edges.length,1)
  assert.equal(report.graph.edges[0].claim,submitted.receipt.ids[0])
  assert.deepEqual(report.check.rules,(await call('check',{view})).rules)
  const md=await call('export',{...query,format:'md'})
  assert(md.includes('路径存在性 TRUE') && md.includes(report.graph.edges[0].id))
  const page=await call('export',{limit:1,offset:1,format:'md',view})
  assert.match(page,/分页结果/)
})

test('large files, LFS pointers, imports without a binding and hidden sources never close a rule',async t=>{
  const w=workspace(t,{'src/main.mjs':"export const x = 1",'src/large.ts':' '.repeat(12*1024*1024+1),
    'src/remote.ts':'version https://git-lfs.github.com/spec/v1\noid sha256:0000\nsize 10\n',
    'src/.env':'not-for-index','src/bad.mjs':"import('./'+path)",'src/generated/go.go':'package app',
    'lib/a.ts':'export const v = 1'})
  w.pin({schema:4,forbidImports:{noLibrary:{from:'src/**',to:'lib/**'}}})
  const first=await w.call('sync',{policy:w.policy})
  assert.deepEqual(first.gaps,{lfs:1,restricted:1,size:1,unsupported:1})
  for (const file of ['src/.env','src/large.ts','src/remote.ts']) {
    await assert.rejects(w.call('read',{file,line:1,view:first.view}),{code:'INVALID_CITATION'})
  }
  const r=await w.call('check')
  assert.equal(r.truth,'UNKNOWN')
  assert.deepEqual(r.rules[0].gaps.map(x=>x.reason).sort(),['dynamic','lfs','restricted','size','unsupported'])
  w.put('src/large.ts',' '.repeat(12*1024*1024)+'x')
  const next=await w.call('sync')
  assert.notEqual(first.snapshot,next.snapshot)
  assert.equal(next.parsed,0)
  assert((await w.call('changes',{since:first.g})).items.some(x=>x.key==='file:src/large.ts'))
})

test('Git submodule entries are inventoried without entering the nested repository',async t=>{
  const w=workspace(t,{'src/a.ts':'export const x=1','.gitignore':'src/hidden/\n'})
  w.git('init','-q')
  w.git('add','.')
  w.git('commit','-qm','initial')
  const rev=w.git('rev-parse','HEAD')
  w.git('update-index','--add','--cacheinfo','160000,'+rev+',src/sub')
  w.git('commit','-qm','module')
  w.put('src/hidden/index.js','export default true')
  w.pin({schema:4,forbidImports:{db:{from:'src/**',to:'node:sqlite'}}})
  const result=await w.call('check',{policy:w.policy})
  assert.equal(result.truth,'UNKNOWN')
  assert.deepEqual(result.rules[0].gaps.map(r=>r.reason).sort(),['gitignored','submodule'])
  const ref=await w.call('files',{ref:'HEAD',state:fixture(t).root})
  assert.equal(ref.items.find(x=>x.file==='src/sub').state,'submodule')
})

test('an as-of query is explicit, a gate cannot use a stale view and output gaps propagate',async t=>{
  const w=workspace(t,{'src/c.mjs':'export function f() { return 1 }'})
  w.pin({schema:4,forbidImports:{db:{from:'src/**',to:'node:sqlite'}}})
  const {view,truth}=await w.call('check',{policy:w.policy})
  assert.equal(truth,'TRUE')
  w.put('src/c.mjs',"import {DatabaseSync} from 'node:sqlite'")
  const saved=await w.call('export',{view})
  assert.equal(saved.freshness,'as-of')
  assert.equal(saved.check.truth,'TRUE')
  await assert.rejects(w.call('check',{view}),{code:'VIEW_CHANGED'})
  const after=await w.call('check')
  assert.equal(after.truth,'FALSE')
  assert.notEqual(after.view,view)
  await assert.rejects(w.call('export',{view}),{code:'VIEW_CHANGED'})
})

test('delete and nested calls are operation sites, never confirmed based on their spelling',async t=>{
  const {call,put}=await pilot(t)
  put(file,"import { stock } from '../ledger/index.ts'\nexport function update(x:string) { delete stock[key(x)] }")
  const {view}=await call('sync')
  const {items}=await call('queue',{view})
  assert.deepEqual(items.map(x=>x.site[0]),['delete','call'])
  assert(!items.some(x=>x.status!=='open'))
  assert.deepEqual((await call('check')).rules.map(r=>r.truth),['FALSE','UNKNOWN'])
})

test('unchanged file reuse never substitutes metadata for hashing or clears prior classifications',async t=>{
  for (const git of [false,true]) {
    const name='dir/deep/f.ts'
    const w=workspace(t,{[name]:'const before = 1','dir/other.js':'export const x=1',
      'image.bin':Buffer.from([0,1,0]),'ref.ts':'version https://git-lfs.github.com/spec/v1\n'})
    if (git) {
      w.git('init','-q')
      w.git('add','.')
    }
    const path=join(w.root,name)
    fs.utimesSync(path,1000,1000)
    const initial=await w.call('sync')
    assert.deepEqual(initial.gaps,{binary:1,lfs:1})
    assert.equal((await w.call('sync')).parsed,0)
    w.put(name,'const after_ = 1')
    fs.utimesSync(path,1000,1000)
    const next=await w.call('sync')
    assert.equal(next.parsed,1)
    assert.notEqual(initial.snapshot,next.snapshot)
    assert.deepEqual(next.gaps,initial.gaps)
    assert.equal((await w.call('find',{names:['after_'],view:next.view})).items.length,1)
    assert.equal((await w.call('read',{file:'dir/other.js',view:next.view})).source,'export const x=1')
    const full=await w.call('sync',{full:true})
    assert.equal(full.view,next.view)
    assert.equal(full.parsed,2)
    assert.deepEqual(full.gaps,initial.gaps)
  }
})

test('a failed Git enumeration cannot reuse a previously passing verdict',async t=>{
  const w=workspace(t,{'src/pass.mjs':'export const n=1'})
  w.git('init','-q')
  w.git('add','.')
  w.git('commit','-qm','tracked')
  w.pin({schema:4,forbidImports:{local:{from:'src/**',to:'node:sqlite'}}})
  const green=await w.call('check',{ref:'HEAD',policy:w.policy})
  assert.equal(green.truth,'TRUE')
  const broken=w.invoke('check','--ref','does-not-exist')
  assert.equal(broken.status,2)
  assert.equal(JSON.parse(broken.stderr).error.code,'GIT_ERROR')
  assert.equal(broken.stdout,'')
  assert.equal((await w.call('check',{ref:'HEAD'})).view,green.view)
})

test('an empty protected target and TS substitutions never turn ambiguity into permission',async t=>{
  const consumer='src/orders/use.mts'
  const w=workspace(t,{[consumer]:"import '../lib/a.mjs'\nimport '../lib/b.js'"})
  w.pin({schema:4,forbidImports:{boundary:{from:'src/orders/**',to:'src/lib/**'}}})
  const check=()=>w.call('check',{policy:w.policy})
  const missing=await check()
  assert.equal(missing.truth,'UNKNOWN')
  assert(missing.rules[0].gaps.some(r=>r.reason==='empty-target'))
  w.put('src/lib/a.mts','export const v=0')
  w.put('src/lib/b.tsx','export const x=1')
  const blocked=await check()
  assert.equal(blocked.truth,'FALSE')
  assert.deepEqual(blocked.rules[0].witnesses.map(x=>x.target),['src/lib/a.mts','src/lib/b.tsx'])
  w.put('src/lib/a.mjs','export const v=42')
  w.put('src/lib/b.ts','export const x=2')
  const uncertain=await check()
  assert.equal(uncertain.truth,'UNKNOWN')
  assert.deepEqual(uncertain.rules[0].gaps.map(x=>x.reason),['ambiguous','ambiguous'])
  assert.equal((await w.call('graph',{view:uncertain.view})).total,0)
  fs.unlinkSync(join(w.root,'src/lib/a.mts'))
  const mixed=await check()
  assert.equal(mixed.truth,'FALSE')
  assert.equal(mixed.rules[0].witnesses[0].target,'src/lib/a.mjs')
  assert.equal(mixed.rules[0].gaps[0].reason,'ambiguous')
})

test('large anchors stay addressable but never suggest that a missing excerpt was complete',async t=>{
  const expression="record('"+'界'.repeat(12000)+"')"
  const w=workspace(t,{'use.ts':expression+'\nreport(1)'})
  const page=await w.call('anchors',{file:'use.ts',role:'call',limit:1})
  assert.equal(page.nextOffset,1)
  const [hit]=page.items
  assert.equal(hit.truncated,true)
  assert.equal(hit.source,undefined)
  assert.deepEqual(hit.bytes,[0,Buffer.byteLength(expression)])
  assert.equal(hit.digest,hash(expression))
  const tail=await w.call('anchors',{file:'use.ts',role:'call',offset:page.nextOffset,view:page.view})
  assert.equal(tail.items[0].source,'report(1)')
  assert.equal(tail.nextOffset,undefined)
})


test('partial review of a batch preserves open questions and corrects the graph on revocation',async t=>{
  const w=await pilot(t)
  const local='application/ledger/index.ts'
  w.put(local,"export const stock = new Map()\nexport function reset(sku:string) { stock.delete(sku) }")
  const {view}=await w.call('sync')
  const first=await w.call('queue',{view,limit:1})
  assert.equal(first.total,2)
  assert.equal(first.nextOffset,1)
  const second=await w.call('queue',{view,offset:1})
  const [a,b]=[...first.items,...second.items].sort((x,y)=>x.file.localeCompare(y.file))
  assert.deepEqual([a.file,b.file],[local,file])
  const batch=[]
  for (const task of [a,b]) {
    const {template}=await w.call('task',{id:task.id,view})
    assert.equal(template.evidence.some(e=>e.role==='import'),task.file===file)
    batch.push({...template,condition:'When the caller reaches the operation',
      reason:'Conditional operation on the bound stock map'})
  }
  const submitted=await w.call('claim submit',{...w.request,batch,'expect-view':view})
  const [accepted,declined]=submitted.receipt.ids
  const approve=w.review(submitted)
  assert.equal(approve.id,accepted)
  const confirmed=await w.call('claim approve',approve)
  const rejected=await w.call('claim reject',{...w.review(confirmed,'reject'),id:declined})
  const current=()=>w.call('coverage').then(r=>r.semantics.directWriteQuestions)
  assert.deepEqual(await current(),{known:2,confirmed:1,proposed:0,open:1})
  const report=await w.call('export',{view:rejected.view})
  assert.deepEqual(report.graph.edges.filter(e=>e.kind==='write').map(e=>e.claim),[accepted])
  assert.equal((await w.call('queue',{path:'application/orders'})).items[0].status,'open')
  const revoked=await w.call('claim revoke',{...w.review(rejected,'revoke'),id:accepted})
  const replayed=await w.call('claim approve',approve)
  assert(replayed.replayed)
  assert.equal(replayed.view,revoked.view)
  assert.deepEqual(await current(),{known:2,confirmed:0,proposed:0,open:2})
  assert(!(await w.call('graph')).edges.some(e=>e.kind==='write'))
  assert.equal((await w.call('check')).rules.find(r=>r.ruleId==='ownership').truth,'UNKNOWN')
  for (const [id,expected] of [[accepted,['submit','approve','revoke']],[declined,['submit','reject']]]) {
    const {items:[item]}=await w.call('claim show',{id})
    assert.deepEqual(item.history.map(e=>e.kind),expected)
    assert(!item.active)
  }
})

test('Python relative package and import-path gaps remain distinct from resolved local module edges',async t=>{
  const w=workspace(t,{'pkg/sub/use.py':"from ..lib import ready\nfrom . import other\nimport os\n",
    'pkg/lib.py':'def ready(): pass\n'})
  const path={from:'pkg/sub/use.py',to:'pkg/lib.py'}
  const actual=await w.call('graph',path)
  assert.equal(actual.pathTruth,'TRUE')
  assert.equal(actual.unresolved,2)
  const deps=async()=>Object.fromEntries((await w.call('coverage')).dependencies.map(r=>[r.state,r.count]))
  assert.deepEqual(await deps(),{'from-list':1,'python-path':1,resolved:1})
  w.put('pkg/lib/__init__.py','from .impl import ready\n')
  await w.call('sync')
  assert.equal((await w.call('graph',path)).pathTruth,'UNKNOWN')
  assert.equal((await deps())['python-reexport'],1)
})
