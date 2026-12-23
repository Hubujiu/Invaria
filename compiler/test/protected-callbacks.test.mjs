import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const rationale='Checked the callback and its downstream effects.'
const human={code:'HUMAN_REQUIRED'}
const cfg='invaria.bindings.json'
const source={
  ts:`export const Red=new Map(), Blue=new Map()
export function Save(){Red.clear()}
export function Idle(){}
export function Run(cb){cb()}
`,
  py:`Red={}
Blue={}
def Save(): Red.clear()
def Idle(): pass
def Run(cb): cb()
`,
  go:`package sample
var Red int
var Blue int
func Save(){Red=1}
func Idle(){}
func Run(cb func()){cb()}
`,
  java:`public class Entry { public static int Red,Blue;
    public static void Save(){Red=1;} public static void Idle(){}
    public static void Run(Runnable cb){cb.run();} }`,
  cs:`using System; public class Entry { public static int Red,Blue;
    public static void Save(){Red=1;} public static void Idle(){}
    public static void Run(Action cb){cb();} }`
}

function scenario(ext,code,check,options={}){
  const file='src/Entry.'+ext, id=name=>file+'#'+name
  const policy={modules:{app:'src'},entities:{red:{binding:id('Red'),owner:'app',public:['Save']},
    blue:{binding:id('Blue'),owner:'app',public:['Run']}}}
  const initial=structuredClone(policy)
  if(options.single)delete initial.entities.blue
  if(options.empty)initial.entities={}
  if(options.granted)initial.entities.red.public.push('Run')
  return fixture({[file]:code,'invaria.json':initial},async(root,put)=>{
    const ask=(name,args={},actor='human')=>pool.run(()=>bus.dispatch(name,args,{root,actor}))
    const ai=(name,args)=>ask(name,args,'ai')
    const model=async()=>(await ask('model')).model
    const snapshot=async()=>[await model(),await ask('history'),await ask('facts')]
    const call=async(name='Run')=>(await model()).uncertainties.find(u=>u.enclosing===id(name)&&u.subject.kind==='call')
    const effects=()=>ask('effects',{start:id('Run'),binding:'red',kind:'write',view:'confirmed'})
    const sync=async(text=code,args={})=>{put({[file]:text});return ask('sync',args)}
    await sync(code,{initFromRepo:true})
    assert(!(await model()).diagnostics.some(d=>['PARSE_ERROR','ENTRY','BINDING'].includes(d.rule)))
    return check({file,id,ask,ai,put,snapshot,call,effects,sync,initial,policy})
  })
}

for(const ext of Object.keys(source)){
  test(ext+' rejects AI closure of a protected callback without callers',()=>
    scenario(ext,source[ext],async({id,ask,ai,snapshot,call,effects})=>{
      const u=await call(),before=await snapshot()
      assert.equal(u.scope,'CRITICAL_PROTECTED')
      const request={id:u.id,rationale}
      await assert.rejects(ai('uncertainty dismiss',request),human)
      for(const to of ['Idle','Save'])await assert.rejects(ai('uncertainty resolve',{...request,to:id(to)}),human)
      const calls=['Idle','Save'].map(name=>({from:u.enclosing,to:id(name)}))
      await assert.rejects(ai('uncertainty resolve',{...request,supplementalFacts:{calls}}),human)
      assert.deepEqual(await snapshot(),before)
      assert.equal((await effects()).truth,'unknown')
      await ask('uncertainty resolve',{...request,to:id('Save')})
      const result=await effects()
      assert.equal(result.truth,'true')
      assert.equal(result.staticTruth,'unknown')
      assert.deepEqual(result.items[0].assumptions,[u.id])
    }))
}

for(const ext of ['ts','py']){
  const py=ext==='py'
  const code=source[ext]
  const run=body=>code.replace(py?'def Run(cb): cb()':'export function Run(cb){cb()}',body)
  const fallback=run(py?'def Run(cb=Save): cb()':'export function Run(cb=Save){cb()}')
  const omitted=run(py?'def relay(cb=Save): cb()\ndef Run(): relay()':
    'function relay(cb=Save){cb()} export function Run(){relay()}')
  const alias=run(py?'def Run(cb): cb=Save; cb()':'export function Run(cb){let f=cb;f()}')

  for(const [label,text] of [['default without a caller',fallback],['omitted callback',omitted],['reassigned or mutable alias',alias]]){
    test(ext+' preserves protected scope for '+label,()=>
      scenario(ext,text,async({id,ai,call,effects})=>{
        const u=await call(text===omitted?'relay':'Run')
        assert.equal(u.scope,'CRITICAL_PROTECTED')
        if(text===alias&&!py)assert.equal(u.kind,'mutable-alias')
        const request={id:u.id,rationale}
        await assert.rejects(ai('uncertainty dismiss',request),human)
        await assert.rejects(ai('uncertainty resolve',{...request,to:id('Save')}),human)
        assert.equal((await effects()).complete,false)
      }))
  }

  test(ext+' checks the proposed edge and the whole binding batch, preserving partial suggestions',()=>
    scenario(ext,code+(py?'def Other(cb): cb()':'export function Other(cb){cb()}'),
      async({id,file,snapshot,ai,ask,put,call,effects})=>{
        const run=await call(),other=await call('Other')
        assert.equal(run.scope,'INTERNAL_CONTAINED')
        await assert.rejects(ai('uncertainty resolve',{id:run.id,to:id('Save'),rationale}),human)
        const rule=(u,target,complete)=>({id:target,from:u.enclosing,uncertaintyId:u.id,kind:'call',
          target:id(target),rationale,complete,evidence:[file]})
        for(const complete of [false,true]){
          put({[cfg]:{version:1,bindings:[rule(other,'Idle',true),rule(run,'Save',complete)]}})
          const before=await snapshot()
          const {items,generationId,reviewDigest}=await ai('bindings preview')
          assert.equal(!!items.find(i=>i.uncertaintyId===run.id).humanRequired,complete)
          assert(!items.find(i=>i.uncertaintyId===other.id).humanRequired)
          const input={generationId,reviewDigest}
          if(complete){
            await assert.rejects(ai('bindings import',input),human)
            assert.deepEqual(await snapshot(),before)
            await ask('bindings import',input)
            assert.equal((await effects()).truth,'true')
          }else{
            await ai('bindings import',input)
            assert.equal((await call()).status,'partial')
            assert.equal((await effects()).truth,'unknown')
            await ai('undo')
          }
        }
      },{single:true}))

  for(const status of ['dismissed','resolved']){
    test(ext+' rolls back the full import when an archived AI decision needs review ('+status+')',async()=>{
      const text=code+(py?'def Other(cb): cb()':'export function Other(cb){cb()}')
      const archive=await scenario(ext,text,async({id,ask,ai,call})=>{
        await ai('uncertainty resolve',{id:(await call('Other')).id,rationale,to:id('Idle')})
        const request={id:(await call()).id,rationale}
        if(status==='dismissed')await ai('uncertainty dismiss',request)
        else await ai('uncertainty resolve',{...request,to:id('Save')})
        return JSON.parse(readFileSync((await ask('resolutions export')).file,'utf8'))
      },{empty:true})
      assert.equal(archive.resolutions.length,2)
      await scenario(ext,text,async({ask,put,snapshot})=>{
        put({'invaria.resolutions.json':archive})
        const before=await snapshot()
        for(const actor of ['ai','human']){
          await assert.rejects(ask('resolutions import',{},actor),human)
          assert.deepEqual(await snapshot(),before)
        }
      },{single:status==='resolved'})
    })
  }

  for(const restore of ['undo','policy import']){
    test(ext+' keeps an expired AI dismissal stale after policy restoration via '+restore,()=>
      scenario(ext,code,async({ask,ai,call,effects,policy,initial})=>{
        const u=await call()
        await ai('uncertainty dismiss',{id:u.id,rationale})
        assert.equal((await effects()).truth,'false')
        await ask('policy import',{policy})
        await stale(call,effects)
        await ask(restore,restore==='undo'?{}:{policy:initial})
        await stale(call,effects)
        await ask('sync',{full:true})
        await stale(call,effects)
      },{granted:true}))
  }

  const entry=run(py?'def Run(cb,x): cb(x)\ndef Other(cb): cb()':
    'export function Run(cb,x){cb(x)} export function Other(cb){cb()}')
  for(const route of ['human','business','ai']){
    test(ext+' undo of a downstream '+route+' choice never restores an expired AI call',()=>
      scenario(ext,entry,async({id,ask,ai,put,call,effects,sync})=>{
        const file='src/Relay.'+ext,to=file+'#Step'
        // The dynamic key in the AI case has its own review contract.
        const key=py?'import Entry\nops=vars(Entry)\ndef Step(k): ops[k]()':
          'import * as ops from "./Entry"; export function Step(k){ops[k]()}'
        put({[file]:route==='ai'?key:py?'def Step(cb): cb()':'export function Step(cb){cb()}'})
        await sync()
        const step=async()=>(await ask('model')).model.uncertainties.find(u=>u.enclosing===to&&u.subject.kind==='call')
        const downstream=await step()
        await ai('uncertainty resolve',{id:(await call('Other')).id,to:id('Idle'),rationale})
        const other=await call('Other')
        await ai('uncertainty resolve',{id:(await call()).id,to,rationale})
        assert.equal((await call()).status,'resolved')
        const review=route==='ai'?ai:ask
        if(route==='business'){
          put({[cfg]:{version:1,bindings:[{id:'step',from:to,uncertaintyId:downstream.id,kind:'call',
            target:id('Save'),rationale,complete:true,evidence:[file]}]}})
          await ask('bindings import')
        }else await review('uncertainty resolve',{id:downstream.id,to:id('Save'),rationale})
        assert.equal((await step()).status,'resolved')
        await stale(call,effects)
        await review('undo')
        assert.equal((await step()).status,'pending')
        await stale(call,effects)
        assert.deepEqual(await call('Other'),other)
        const model=await ask('model'),facts=await ask('facts')
        await sync(entry,{full:true})
        assert.deepEqual((await ask('model')).model,model.model)
        assert.deepEqual((await ask('facts')).facts,facts.facts)
      },{single:true}))
  }

  const helper=py?'def step(): pass':'function step(){}'
  const before=code.replace(py?'Idle(): pass':'Idle(){}',py?'Idle(): step()':'Idle(){step()}')+helper
  const after=before.replace(helper,py?'def step(): Red.clear()':'function step(){Red.clear()}')
  for(const viaUndo of [false,true]){
    test(ext+' revalidates an internal AI call on '+(viaUndo?'undo after a helper edit':'a new downstream write'),()=>
      scenario(ext,before,async({id,ai,call,sync,effects})=>{
        const u=await call()
        await ai('uncertainty resolve',{id:u.id,rationale,to:id('Idle')})
        assert.equal((await effects()).truth,'false')
        if(viaUndo)await ai('uncertainty reopen',{id:u.id,rationale})
        const changed=await sync(after)
        if(viaUndo)await ai('undo')
        else assert(changed.stale.includes(u.id))
        await stale(call,effects)
        await sync(before,{full:true})
        await stale(call,effects)
      },{single:true}))
  }
}

async function stale(call,effects){
  const u=await call()
  assert.equal(u.status,'stale')
  assert.equal(u.resolution.staleReason,'review-required')
  assert.equal((await effects()).truth,'unknown')
}
