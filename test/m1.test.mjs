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
