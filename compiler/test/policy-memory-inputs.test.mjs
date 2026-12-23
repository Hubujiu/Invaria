import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const file='src/use.ts', store='src/store.js', python='src/other.py'
const id=name=>file+'#'+name
const entity=(binding,...entries)=>({binding,owner:'main',public:entries})
const location=(binding,...entries)=>({...entity(binding,...entries),bindingMode:'location'})
const run=(files,entities,check)=>()=>fixture({...files,'invaria.json':{
  modules:{main:'src'},entities
}},async(root,put)=>{
  const ask=(cmd,args={},actor='human')=>pool.run(()=>bus.dispatch(cmd,args,{root,actor}))
  const sync=async(changes={},args={})=>{put(changes);return ask('sync',args)}
  const model=async()=>(await ask('model')).model
  const query=(start,view='possible',args={})=>ask('effects',{start,view,kind:'write',...args})
  const snapshot=async()=>[(await ask('facts')).facts,await model(),(await ask('projection')).projection]
  const full=async()=>{
    const before=await snapshot()
    await sync({},{full:true})
    assert.deepEqual(await snapshot(),before)
  }
  await sync({},{initFromRepo:true})
  assert(!(await model()).diagnostics.some(d=>['BINDING','ENTRY','PARSE_ERROR'].includes(d.rule)))
  await check({ask,model,query,sync,full})
})
const site=(m,fn)=>m.uncertainties.find(u=>u.enclosing===fn && u.evidence.flow?.role==='receiver')
const rule=(m,entity,rule='ENTRY_SCOPE')=>m.reasoning.rules.find(r=>r.rule===rule&&r.entity===entity)
const truths=row=>[row.truth,row.staticTruth]
const rationale='Reviewed the containers passed at both call sites.'
const source=`import fs from 'node:fs'
export const blue = new Map()
const path='out'
export function writeFile(){fs.writeFileSync(path,'ok')}
export function writeDir(){fs.mkdirSync(path)}
function clear(value){value.clear()}
function read(value){value.get('key')}
function opaque(value){value.unknown()}
function put(value){value[0]=2}
function relay(input){clear(input);read(input);opaque(input);put(input)}
export function known(){relay(blue)}
export function external(input){relay(input)}`

test('Only demonstrated memory writes keep a compatible sibling in scope for external arguments',run({
  [file]:source,
  [store]:'export const red = new Map(); export function save(){ red.clear() }',
  [python]:'foreign = {}\ndef mutate(): foreign.clear()\ndef append(): pass',
  'src/schema.sql':'CREATE TABLE notes(id INTEGER);'
},{
  red:entity(store+'#red','save'),blue:entity(id('blue'),'known','external'),
  disk:location(id('path::file'),'writeFile'),folder:location(id('path::directory'),'writeDir'),
  foreign:entity(python+'#foreign','mutate'),table:entity('src/schema.sql#notes','append')
},async({model,query,sync,full})=>{
  async function verify(open){
    const m=await model()
    const clear=site(m,id('clear')),put=site(m,id('put'))
    assert.deepEqual(clear.evidence.flow.effects,[{kind:'write',method:'clear',target:id('blue')}])
    assert.equal(put.subject.effectBound,'may-write')
    for(const u of [clear,put]){
      assert.deepEqual(u.evidence.flow.targets,[id('blue')])
      assert.deepEqual(u.entities,open?['blue','red']:['blue'])
      assert.deepEqual(u.entryScopeOnly,open?['red']:undefined)
      assert.equal(rule(m,'red').assumptions.includes(u.id),open)
      for(const entity of ['disk','folder','table','foreign'])
        assert(!rule(m,entity).assumptions.includes(u.id))
      for(const name of ['OWNER_WRITE','PRIVATE_ENTRY'])assert(!rule(m,'red',name).assumptions.includes(u.id))
    }
    assert.deepEqual(truths(rule(m,'red')),open?['unknown','unknown']:['true','true'])
    for(const name of ['read','opaque']){
      const u=site(m,id(name))
      assert(!u.evidence.flow.effects?.some(e=>e.kind==='write'))
      assert(!rule(m,'red').assumptions.includes(u.id))
      assert(!u.entities.includes('red'))
    }
    if(open){
      const result=await query(id('external'),'possible',{binding:'red'})
      assert.deepEqual(truths(result),['unknown','unknown'])
      assert.equal(result.complete,false)
      assert.deepEqual(result.items,[])
    }
    assert(!m.accesses.some(e=>[clear.enclosing,put.enclosing].includes(e.from)))
    await full()
  }
  await verify(true)
  await sync({[file]:source.replace('external(input){relay(input)','external(input){relay(blue)')})
  await verify(false)
  await sync({[file]:source})
  await verify(true)
}))

const records=`red={}
blue={}
green={}
def idle(): green.clear()
def clear(value): value.clear()
def known(): clear(blue)
def other(input): clear(red)
`
const py=name=>python+'#'+name
test('An exact pair of memory arguments stays separate until an external input invalidates its approval',run({
  [python]:records
},{
  blue:entity(py('blue'),'known'),red:entity(py('red'),'other'),green:entity(py('green'),'idle')
},async({model,query,ask,sync,full})=>{
  const start=py('clear'),u=site(await model(),start)
  assert.deepEqual(u.entities,['blue','red'])
  assert.deepEqual(u.evidence.flow.targets,[py('blue'),py('red')])
  for(const [fn,field] of [['known','blue'],['other','red']]){
    const result=await query(py(fn))
    assert.deepEqual(result.items.map(i=>i.binding),[py(field)])
  }
  const partial={id:u.id,kind:'write',binding:py('blue'),rationale}
  await assert.rejects(ask('uncertainty resolve',partial),{code:'INVALID_RESOLUTION'})
  const accesses=['blue','red'].map(name=>({from:start,binding:py(name),kind:'write'}))
  const input={id:u.id,supplementalFacts:{accesses},rationale}
  await assert.rejects(ask('uncertainty resolve',input,'ai'),{code:'HUMAN_REQUIRED'})
  await ask('uncertainty resolve',input)
  for(const [fn,field] of [['known','blue'],['other','red']]){
    const result=await query(py(fn),'confirmed')
    assert.deepEqual(result.items.map(i=>i.binding),[py(field)])
    assert.deepEqual(result.items[0].assumptions,[u.id])
  }
  assert(!rule(await model(),'green').assumptions.includes(u.id))
  await full()
  const edit=await sync({[python]:records.replace('clear(red)','clear(input)')})
  assert(edit.stale.includes(u.id))
  const after=await model(),changed=site(after,start)
  assert.equal(changed.status,'stale')
  assert.deepEqual(changed.evidence.flow.targets,[py('blue')])
  assert.deepEqual(changed.entryScopeOnly,['green'])
  assert.deepEqual(truths(rule(after,'green')),['unknown','unknown'])
  assert(rule(after,'green').assumptions.includes(u.id))
  assert.deepEqual((await query(py('other'),'confirmed')).items,[])
  await full()
  await sync({[python]:records})
  const restored=site(await model(),start)
  assert.equal(restored.status,'stale')
  assert.deepEqual(restored.entities,['blue','red'])
  assert.deepEqual((await query(py('known'),'confirmed')).items,[])
  await full()
}))

test('An open indexed update with no known caller affects mutable memory only through its write',run({
  [file]:`export class Limits { #count=3; #enabled=true; #pending=null }
export const red=[1], blue=[2]
export function first(){}
export function inspect(){}
export function change(input){input[0]+=1}`
},{
  red:entity(id('red'),'first'),blue:entity(id('blue'),'change'),
  count:location(id('Limits.private:count'),'inspect'),enabled:location(id('Limits.private:enabled'),'inspect'),
  pending:location(id('Limits.private:pending'),'inspect')
},async({model,ask,query,full})=>{
  const m=await model(),start=id('change')
  const write=m.uncertainties.find(u=>u.enclosing===start&&u.reason.code==='VALUE_WRITE')
  const read=m.uncertainties.find(u=>u.enclosing===start&&u.reason.code==='UPDATE_INPUT')
  assert.deepEqual(write.evidence.flow.targets,[])
  assert.deepEqual(write.entryScopeOnly,['red'])
  assert.deepEqual(write.entities,['red'])
  assert.equal(write.action,'block')
  assert.equal(m.verdict,'blocked')
  assert.deepEqual(rule(m,'red').assumptions,[write.id])
  assert.deepEqual(read.entities,[])
  const {facts}=await ask('facts')
  for(const [field,kind] of [['count','number'],['enabled','boolean'],['pending','null']]){
    assert.equal(facts.symbols.find(s=>s.id===id('Limits.private:'+field)).valueKind,kind)
    assert.deepEqual(truths(rule(m,field)),['true','true'])
  }
  const result=await query(start,'possible',{binding:'red'})
  assert.deepEqual(result.items,[])
  assert.deepEqual(truths(result),['unknown','unknown'])
  assert.equal(result.complete,false)
  await full()
}))
