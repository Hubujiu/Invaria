import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { validateManifest } from '../core/schema.mjs'
import { fixture } from './helpers.mjs'

const file = 'src/core.ts', main = 'src/api.ts'
const policy = {modules:{core:'src'},entities:{
  primary:{owner:'core',binding:'core#main',public:['Start']},
  records:{owner:'core',binding:'core#rows',public:['Save']}
}}
const source = `export const main=new Map()
export const rows=new Map()
export function Save(){rows.clear()}
function noop(){}`
const run = (files,body)=>()=>fixture({'invaria.json':policy,...files},async(root,put)=>{
  const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  const model = async(variant='default')=>(await ask('model',{variant})).model
  const full = async()=>{
    const state = await model()
    const sync = await ask('sync',{full:true})
    assert.deepEqual(await model(),state)
    return sync
  }
  await ask('sync',{initFromRepo:true})
  await body({ask,put,model,full})
})
const site = (m,id)=>m.uncertainties.find(u=>u.enclosing===id && u.subject.kind==='call')
const rule = (m,entity,rule='ENTRY_SCOPE')=>m.reasoning.rules.find(r=>r.rule===rule && r.entity===entity)
const outcome = r=>[r.truth,r.staticTruth]
const protectedSite = (u,entities)=>{
  assert.deepEqual(u.entities,entities)
  assert.equal(u.scope,'CRITICAL_PROTECTED')
  assert.equal(u.action,'block')
}
const rationale = 'Reviewed this specific invocation.'

test('an open invocation affects only unauthorized siblings of an entry that reaches it',run({
  [file]:source+`
function invoke(cb){cb()}
function disconnected(cb){cb()}
function idle(){}
function closed(k){(k?noop:idle)()}
export function Start(cb){closed(true); invoke(cb)}`
},async({model,ask,put,full})=>{
  const m = await model()
  const u = site(m,file+'#invoke')
  protectedSite(u,['records'])
  assert.deepEqual(outcome(rule(m,'records')),['unknown','unknown'])
  assert.deepEqual(rule(m,'records').assumptions,[u.id])
  for (const name of ['OWNER_WRITE','PRIVATE_ENTRY']) assert.deepEqual(outcome(rule(m,'records',name)),['true','true'])
  assert.deepEqual(outcome(rule(m,'primary')),['true','true'])
  for (const name of ['closed','disconnected']) {
    const v = site(m,file+'#'+name)
    assert.equal(v.action,'warn')
    assert.deepEqual(v.entities,[])
  }
  assert.equal(site(m,file+'#closed').evidence.candidateSetClosed,true)
  assert.equal((await ask('effects',{start:'Start',view:'possible'})).total,0)
  const before = (await ask('facts')).facts
  await ask('uncertainty resolve',{id:u.id,to:file+'#noop',rationale})
  assert.deepEqual(outcome(rule(await model(),'records')),['true','unknown'])
  assert.deepEqual((await ask('facts')).facts,before)
  await ask('uncertainty reopen',{id:u.id,rationale})
  await ask('uncertainty resolve',{id:u.id,to:file+'#Save',rationale})
  assert.deepEqual(outcome(rule(await model(),'records')),['false','unknown'])
  put({[file]:source+'\nfunction invoke(cb){ cb(42) }\nexport function Start(cb){invoke(cb)}'})
  assert.deepEqual((await ask('sync')).stale,[u.id])
  const stale = await model()
  protectedSite(site(stale,u.enclosing),['records'])
  assert.deepEqual(outcome(rule(stale,'records')),['unknown','unknown'])
  assert(!stale.calls.some(c=>c.uncertaintyId))
  await full()
}))

test('static and candidate call cycles carry only the visited entity, and never a confirmed path',run({
  [file]:source+`
function relay(k){if(k) drive(false); (k?noop:Save)()}
function drive(k){relay(k)}
export function Start(k){(k?drive:noop)(k)}`
},async({ask,model,full})=>{
  const m = await model(), start = file+'#Start', outer = site(m,start), inner = site(m,file+'#relay')
  for (const u of [outer,inner]) protectedSite(u,['records'])
  assert.equal(outer.scopeBeforePropagation,'INTERNAL_CONTAINED')
  assert.equal((await ask('effects',{start,kind:'write'})).total,0)
  const result = await ask('effects',{start,kind:'write',view:'possible'})
  assert.deepEqual(result.items.map(i=>i.binding),[file+'#rows'])
  assert.deepEqual(new Set(result.items[0].hypotheses),new Set([outer.id,inner.id]))
  assert.equal((await ask('findings',{rule:'ENTRY_SCOPE'})).total,0)
  await ask('policy import',{policy:{...policy,uncertainty:{INTERNAL_CONTAINED:'block',CRITICAL_PROTECTED:'warn'}}})
  protectedSite(site(await model(),start),['records'])
  await full()
}))

test('the same declaration in two builds keeps its candidate chain and review in the right build',run({
  [main]:source,
  [file]:"import {next} from '@active'; function idle(){} export function Start(k){(k?next:idle)()}",
  'src/a.ts':'export function next(){}',
  'src/b.ts':"import {Save} from './api'; function idle(){} export function next(k){(k?Save:idle)()}",
  'invaria.analysis.json':{ecmascript:{paths:{'@active':['src/a.ts']},variants:{alt:{paths:{'@active':['src/b.ts']}}}}}
},async({ask,model,put})=>{
  const start = file+'#Start', current = async variant=>site(await model(variant),start)
  const a = await current(), b = await current('alt')
  assert.notEqual(a.id,b.id)
  assert.deepEqual(a.entities,[])
  assert.equal(a.action,'warn')
  protectedSite(b,['records'])
  for (const u of [a,b]) await ask('uncertainty resolve',{id:u.id,to:file+'#idle',rationale})
  put({'src/b.ts':"import {Save} from './api'; function idle(){} export function next(k){(!k?Save:idle)()}"})
  const edit = await ask('sync')
  assert.deepEqual(edit.stale,[b.id])
  assert.equal((await current()).status,'resolved')
  const changed = await model('alt')
  protectedSite(site(changed,start),['records'])
  assert(!changed.calls.some(c=>c.uncertaintyId))
  assert.equal((await ask('sync',{full:true})).factsSha,edit.factsSha)
  assert.deepEqual(await model('alt'),changed)
}))

test('a guarded delivery uses only its arm, including indirect candidate writes in that arm',run({
  'src/core.go':`package core
var Main,Rows int
var Jobs=make(chan int)
var Stop=make(chan int)
func Start(){ Jobs <- 1 }
func Save(){ Rows++ }
func bump(){ Main++ }
func run(cb func()){ cb() }
func consume(){select{ case <-Jobs: run(bump); case <-Stop: Save() }}
`,
  'invaria.json':{modules:policy.modules,entities:{
    primary:{...policy.entities.primary,binding:'core#Main'},records:{...policy.entities.records,binding:'core#Rows'}
  }}
},async({ask,model,full})=>{
  const m = await model(), u = site(m,'src/core.go#Start')
  assert(u.evidence.dispatchWindows)
  protectedSite(u,['primary'])
  assert(!rule(m,'records').assumptions.includes(u.id))
  const possible = await ask('effects',{start:u.enclosing,view:'possible'})
  assert.deepEqual(possible.items.map(i=>[i.entity,i.kind]).sort(),[['primary','read'],['primary','write']])
  assert.equal(possible.items.find(i=>i.kind==='read').path.at(-1).implicit,'previous-value')
  assert.equal((await ask('effects',{start:u.enclosing})).total,0)
  await ask('uncertainty dismiss',{id:u.id,rationale})
  const next = await model()
  assert(rule(next,'primary').assumptions.includes(u.id))
  assert(!rule(next,'records').assumptions.includes(u.id))
  await full()
}))

test('file and directory operations keep disjoint review targets through a callback',run({
  [file]:`import fs from 'node:fs'
const file='x', dir='cache'
export const main=new Map()
export function Save(){fs.writeFileSync(file,'test')}
export function Remove(){fs.mkdirSync(dir)}
function deliver(cb){cb()}
function put(){fs.writeFileSync(file,'append')}
export function Start(){deliver(put); fs.writeFileSync('unknown','pending')}`,
  'invaria.json':{modules:policy.modules,entities:{
    primary:policy.entities.primary,
    data:{owner:'core',binding:file+'#file::file',bindingMode:'location',public:['Save']},
    folder:{owner:'core',binding:file+'#dir::directory',bindingMode:'location',public:['Remove']}
  }}
},async({model,ask,full})=>{
  const m = await model()
  const dispatch = site(m,file+'#deliver')
  protectedSite(dispatch,['data'])
  assert(!rule(m,'folder').assumptions.includes(dispatch.id))
  const open = m.uncertainties.find(u=>u.subject.effectBound==='may-write' && !u.evidence.flow.targets.length)
  protectedSite(open,['data'])
  const args = {start:'Start',kind:'write'}
  assert.equal((await ask('effects',args)).total,0)
  assert.deepEqual((await ask('effects',{...args,view:'possible'})).items.map(i=>i.entity),['data'])
  await full()
}))

test('a reviewed branch closing a downstream gap leaves a static assumption on that choice',run({
  [file]:source+`
function hidden(cb){cb()}
export function Start(k,cb){(k?hidden:noop)(cb)}`
},async({model,ask,full})=>{
  const m = await model(), outer = site(m,file+'#Start'), inner = site(m,file+'#hidden')
  protectedSite(inner,['records'])
  assert.deepEqual(outcome(rule(m,'records')),['unknown','unknown'])
  await ask('uncertainty resolve',{id:outer.id,to:file+'#noop',rationale})
  const closed = await model()
  assert.equal(site(closed,inner.enclosing).action,'warn')
  assert.deepEqual(outcome(rule(closed,'records')),['true','unknown'])
  assert.deepEqual(rule(closed,'records').assumptions,[outer.id])
  await full()
  await ask('uncertainty reopen',{id:outer.id,rationale})
  protectedSite(site(await model(),inner.enclosing),['records'])
}))

test('a shared helper carries its actual callback at each upstream dispatch',run({
  [file]:source+`
function first(){ main.clear() }
function second(){ rows.clear() }
function invoke(cb){ cb() }
function left(){ invoke(first) }
function right(){ invoke(second) }
export function Start(k){ (k?left:noop)() }
export function Other(k){ (k?right:noop)() }`
},async({model,ask,full})=>{
  const m = await model()
  protectedSite(site(m,file+'#invoke'),['primary','records'])
  for (const [name,id] of [['Start','primary'],['Other','records']]) {
    const u = site(m,file+'#'+name)
    protectedSite(u,[id])
    const result = await ask('effects',{start:u.enclosing,kind:'write',view:'possible'})
    assert.deepEqual(result.items.map(i=>i.entity),[id])
  }
  await full()
}))

const client = 'src/client.ts'
test('a stale direct write keeps exactly its reviewed owner in scope without restoring the write',run({
  'invaria.json':{...policy,modules:{core:file,client}},
  [file]:source+'\nexport function Start(){}',
  [client]:'export function incoming(cb){cb()}'
},async({model,ask,put,full})=>{
  const start = client+'#incoming', u = site(await model(),start)
  assert.equal(u.action,'warn')
  assert.deepEqual(u.entities,[])
  await ask('uncertainty resolve',{id:u.id,binding:file+'#rows',kind:'write',rationale})
  assert.deepEqual(outcome(rule(await model(),'records','OWNER_WRITE')),['false','unknown'])
  put({[client]:'export function incoming(cb){cb(4)}'})
  assert.deepEqual((await ask('sync')).stale,[u.id])
  for (const restored of [false,true]) {
    if (restored) {
      put({[client]:'export function incoming(cb){cb()}'})
      await ask('sync')
    }
    const m = await model()
    protectedSite(site(m,start),['records'])
    assert.equal(site(m,start).status,'stale')
    assert.deepEqual(outcome(rule(m,'records','OWNER_WRITE')),['unknown','unknown'])
    assert.deepEqual(outcome(rule(m,'primary','OWNER_WRITE')),['true','true'])
    assert.equal((await ask('effects',{start,view:'possible'})).total,0)
    assert.equal((await ask('effects',{start})).total,0)
    await full()
  }
}))

test('an owner boundary terminates implicit sibling authority while a supplied target remains visible',run({
  'invaria.json':{...policy,modules:{core:file,client}},
  [file]:source+"\nimport {invoke} from './client'; export function Start(cb){invoke(cb)}",
  [client]:'export function invoke(cb){cb()}'
},async({model,put,ask})=>{
  const use = client+'#invoke'
  assert.deepEqual(site(await model(),use).entities,[])
  put({[file]:source+"\nimport {invoke} from './client'; export function Start(){invoke(Save)}"})
  await ask('sync')
  const m = await model()
  protectedSite(site(m,use),['records'])
  assert.deepEqual((await ask('effects',{start:'Start',kind:'write',view:'possible'})).items.map(i=>i.entity),['records'])
  assert(!m.diagnostics.some(d=>d.rule==='OWNER_WRITE' || d.rule==='ENTRY_SCOPE'))
}))

test('a repeated wide dispatch visits protected candidates beyond the preview',run({
  [main]:source,
  [file]:"import * as ports from './ports'\nexport function Start(k){"+'ports[k]();'.repeat(30)+'}',
  'src/ports.ts':"import {Save} from './api'\nfunction noop(){}\n"+
    Array.from({length:90},(_,i)=>'export function f'+i+'(){}').join('\n')+
    '\nexport function zzz(flag){(flag?Save:noop)()}'
},async({model,ask,full})=>{
  const m = await model(), start = file+'#Start', issues = m.uncertainties.filter(u=>u.enclosing===start)
  assert.equal(issues.length,30)
  for (const u of issues) {
    assert.equal(u.evidence.candidates.length,16)
    assert(!u.evidence.candidates.some(c=>c.name==='zzz'))
    protectedSite(u,['records'])
  }
  assert.deepEqual((await ask('effects',{start,kind:'write',view:'possible'})).items.map(i=>i.entity),['records'])
  assert.equal((await ask('effects',{start})).total,0)
  await full()
}))

const entry = 'src/entry.py', native = 'src/port.c', bridge = 'src/link.py'
const entity = (binding,name)=>({owner:'core',binding,public:[name]})
const domains = entities=>({modules:policy.modules,entities})
const python = 'main = {}\ndef Start(cb): cb()\n'
const library = `int Rows[1]={0},Other[1]={0};
int Save(int n){ Rows[0]=n; return n; }
int Send(int n){ return Save(n); }
int Separate(int n){ Other[0]=n; return n; }
`
const foreign = `import ctypes as ffi
lib = ffi.CDLL("./libport.so")
send = lib.Send
send.argtypes = (ffi.c_int32,)
send.restype = ffi.c_int32
def Bridge(n): return send(n)
`

test('a shared module supplies no foreign runtime bridge, but a linked ABI reaches its exact resource',run({
  'invaria.json':domains({primary:entity(entry+'#main','Start'),records:entity(native+'#Rows','Save'),
    unrelated:entity(native+'#Other','Separate')}),
  [entry]:python,[native]:library
},async({model,put,ask,full})=>{
  const start = entry+'#Start', initial = await model(), u = site(initial,start)
  assert.equal(initial.verdict,'pass')
  assert.equal(u.action,'warn')
  assert.equal(u.truth,'unknown')
  assert.deepEqual(u.entities,[])
  assert.equal(initial.entities.find(e=>e.id==='primary').proofs[0].truth,'unknown')
  assert.equal((await ask('facts')).facts.files.some(f=>Object.hasOwn(f,'runtimeGroup')),false)
  put({[bridge]:foreign})
  await ask('sync')
  const linked = await model()
  assert(linked.calls.some(c=>c.from===bridge+'#Bridge' && c.to===native+'#Send' && c.via.domain==='abi'))
  protectedSite(site(linked,start),['records'])
  assert.deepEqual(outcome(rule(linked,'records')),['unknown','unknown'])
  assert.deepEqual(outcome(rule(linked,'unrelated')),['true','true'])
  assert(!linked.calls.some(c=>c.from===start))
  assert.equal((await ask('effects',{start,view:'possible'})).total,0)
  await full()
  put({[bridge]:null})
  await ask('sync')
  assert.deepEqual(await model(),initial)
}))

test('an explicit shared runtime preserves open call risk across language plugins',run({
  'invaria.json':domains({primary:entity('src/Api.java#Main','Start'),records:entity('src/Data.kt#Rows','Save'),
    queue:entity('src/Log.scala#More','Append'),other:entity(entry+'#extra','Other')}),
  'src/Api.java':`package app;
public class Api {
  public static int[] Main = {0};
  public static void Start(Runnable callback){ callback.run(); }
}`,
  'src/Data.kt':'package data\nval Rows = intArrayOf(0)\nfun Save(n: Int){Rows[0] = n}',
  'src/Log.scala':'package log\nobject Entries { val More = Array(0); def Append(n: Int): Unit = {More(0)=n} }',
  [entry]:'extra={}\ndef Other(): extra.clear()'
},async({model,ask,full})=>{
  const {facts} = await ask('facts')
  const grouped = facts.files.filter(f=>f.runtimeGroup==='jvm')
  assert.equal(grouped.length,3)
  assert.equal(new Set(grouped.map(f=>f.language)).size,3)
  const start = 'src/Api.java#Start'
  protectedSite(site(await model(),start),['queue','records'])
  assert.equal((await ask('effects',{start,view:'possible'})).total,0)
  await full()
}))

test('one language plugin can cover several extensions, and external storage remains shared',run({
  'invaria.json':domains({primary:entity(file+'#main','Start'),records:entity('src/port.js#rows','Save'),
    table:entity('src/schema.sql#notes','Append'),other:entity(entry+'#extra','Other')}),
  [file]:'export const main=new Map(); export function Start(cb){cb()}',
  'src/port.js':'export const rows=new Map(); export function Save(){rows.clear()}',
  'src/schema.sql':'CREATE TABLE notes(id INTEGER);',
  [entry]:'extra={}\ndef Other(): extra.clear()\ndef Append(): pass'
},async({model,ask,full})=>{
  const m = await model()
  protectedSite(site(m,file+'#Start'),['records','table'])
  assert.equal((await ask('effects',{start:'Start',view:'possible'})).total,0)
  assert(!m.diagnostics.some(d=>d.rule==='OWNER_WRITE' || d.rule==='ENTRY_SCOPE'))
  await full()
}))

test('a language runtime group is optional and distinct from the plugin command',()=>{
  const manifest = {kind:'language',id:'lang-group',version:'1',extensions:['.group'],runtime:'node'}
  assert.equal(validateManifest(manifest).runtimeGroup,undefined)
  assert.equal(validateManifest({...manifest,runtimeGroup:'example-runtime'}).runtime,'node')
  for (const update of [{runtimeGroup:''},{runtimeGroup:'bad id'},{kind:'framework',runtimeGroup:'runtime'}])
    assert.throws(()=>validateManifest({...manifest,...update}),{code:'PLUGIN_CONTRACT'})
})
