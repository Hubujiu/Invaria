import assert from 'node:assert/strict'
import test from 'node:test'
import {readFileSync} from 'node:fs'
import {bus} from '../commands/index.mjs'
import {claimDigest} from '../core/overlay.mjs'
import {transaction} from '../core/store.mjs'
import {fixture} from './helpers.mjs'

const human = {code:'HUMAN_REQUIRED'}, invalid = {code:'INVALID_RESOLUTION'}
const rationale = 'Checked the operation and its receiver.'
const cfg = 'invaria.bindings.json'
const role = analyze=>Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,analyze:c=>analyze(c,id)}]))
const run = (files,check)=>()=>fixture(files,async(root,put)=>{
  const ask = (command,args={},options={})=>bus.dispatch(command,args,{root,...options})
  const ai = (command,args)=>ask(command,args,{actor:'ai'})
  const preview = ()=>ai('bindings preview')
  const model = async()=>(await ask('model')).model
  const approve = async(actor='human')=>{
    const {reviewDigest,generationId} = await preview()
    return ask('bindings import',{reviewDigest,generationId},{actor})
  }
  const archive = async()=>JSON.parse(readFileSync((await ask('resolutions export')).file,'utf8'))
  await ask('sync',{initFromRepo:true})
  await check({root,put,ask,ai,approve,preview,model,archive})
})

for (const [file,text] of Object.entries({
  'src/port.ts':"import fs from 'node:fs'; export function ok(){} export class Driver {path='a'; save(){fs.writeFileSync(this.path,'x')}}",
  'src/port.py':"def ok(): pass\nclass Driver:\n    def __init__(self): self.path='a'\n    def save(self): open(self.path,'w')\n"
})) {
  const carrier = file+'#Driver.path', binding = carrier+'::file'
  const files = {[file]:text,'invaria.json':{modules:{port:'src'},entities:{data:{owner:'port',
    binding,bindingMode:'location',public:['ok']}}}}
  test(file+': file operations cannot be closed with a path field or a read',run(files,
    async({root,ask,ai,approve,model,put,archive,preview})=>{
      const u = (await model()).uncertainties.find(u=>u.subject.effectBound==='may-write' &&
        u.evidence.flow?.targets.includes(binding))
      assert.equal(u.evidence.flow.resourceKind,'file')
      const {id,enclosing:start} = u, request = {id,rationale,binding,kind:'write'}
      const effects = ()=>ask('effects',{start,binding:'data',kind:'write'})
      await assert.rejects(ai('uncertainty resolve',request),human)
      await assert.rejects(ai('uncertainty dismiss',{id,rationale}),human)
      await assert.rejects(ask('uncertainty resolve',{...request,binding:carrier}),invalid)
      await assert.rejects(ask('uncertainty resolve',{...request,kind:'read'}),invalid)
      const set = (target,complete)=>put({[cfg]:{version:1,bindings:[{id:'disk',kind:'write',target,
        from:start,uncertaintyId:id,rationale,evidence:[file],complete}]}})
      set(carrier,true)
      await assert.rejects(preview(),invalid)
      set(carrier,false)
      assert.deepEqual((await approve('ai')).change.partial,1)
      assert.equal((await effects()).truth,'unknown')
      await ask('undo')
      set(binding,true)
      assert.equal((await preview()).items[0].humanRequired,true)
      await assert.rejects(approve('ai'),human)
      await approve()
      const result = await effects()
      assert.equal(result.truth,'true')
      assert.equal(result.staticTruth,'unknown')
      const doc = await archive()
      const [row] = doc.resolutions
      row.provenance.actor = 'ai'
      row.claimDigest = claimDigest(row)
      await ask('undo')
      put({'share.json':doc})
      await assert.rejects(ask('resolutions import',{file:'share.json'}),human)
      // Simulate an active record created by an older engine. Revalidation
      // must protect the graph even without any source or declaration edits.
      await transaction(root,'write',({write})=>write.resolution(row))
      assert.deepEqual((await ask('sync')).stale,[id])
      assert.equal((await effects()).truth,'unknown')
      assert.equal((await model()).uncertainties.find(x=>x.id===id).resolution.staleReason,'review-required')
    }))
}

const app='src/app.ts', io='src/caller.ts', idle=app+'#idle'
const source = "import * as box from './app'; export function relay(choice){box[choice]()}"
const files = {
  'src/store.ts':'export const logs = new Map()',
  [app]:"import {logs} from './store'; export function commit(){logs.clear()} export function idle(){}",
  [io]:source,
  'invaria.json':{modules:{app:[app,'src/store.ts'],use:io},
    entities:{records:{owner:'app',binding:'app#logs',public:['commit','idle']}}}
}
const dispatch = async model=>(await model()).uncertainties.find(x=>x.enclosing===io+'#relay')
const vote = {effect:'call',targets:[idle,app+'#commit'],evidence:[io],complete:true,rationale}
test('local review survives stripping analysis from a declaration, replacing it or re-importing an older AI resolution',
  run(files,async({ask,ai,model,put,archive,preview,approve})=>{
    const {id} = await dispatch(model), input = {id,to:idle,rationale}
    await ai('uncertainty resolve',input)
    const original = await archive()
    await ask('undo')
    const {items:[{rule}]} = await ask('bindings generate',{ids:[id]},{analysts:role(()=>vote)})
    assert(rule.analysis)
    await ask('sync')
    await run({...files,[cfg]:{version:1,bindings:[rule]}},async({ai,ask})=>{
      assert.equal((await ask('bindings reviews')).total,0)
      await assert.rejects(ai('uncertainty resolve',input),human)
    })()
    await assert.rejects(ai('uncertainty resolve',input),human)
    await assert.rejects(ai('uncertainty dismiss',{id,rationale}),human)
    await assert.rejects(ai('resolutions import'),human)
    const {analysis,...rest} = rule
    put({[cfg]:{version:1,bindings:[{...rest,id:'replacement',targets:[idle]}]}})
    await ask('sync')
    assert.equal((await preview()).items[0].humanRequired,true)
    await assert.rejects(approve('ai'),human)
    assert.equal((await model()).verdict,'blocked')
    const row = original.resolutions[0]
    assert.equal(row.provenance.actor,'ai')
    await ask('uncertainty resolve',input)
    assert.equal((await model()).verdict,'pass')
  }))

test('an unpublished independent opinion cannot be discarded with an AI dismissal',run(files,
  async({ask,ai,model})=>{
    const {id} = await dispatch(model)
    const result = await ask('bindings generate',{ids:[id]},{analysts:role((_,name)=>
      name==='proposer' ? vote : {...vote,targets:[idle]})})
    assert.equal(result.written,false)
    assert.equal(result.items[0].status,'disputed')
    await assert.rejects(ai('uncertainty dismiss',{id,rationale}),human)
    assert.equal((await dispatch(model)).status,'pending')
  }))

test('an escalation survives stale, disappearance, restoration and an AI undo attempt',run(files,
  async({ask,ai,model,put,archive})=>{
    const {id} = await dispatch(model)
    await ai('uncertainty resolve',{id,to:idle,rationale})
    await archive()
    await ai('undo')
    await ai('uncertainty escalate',{id,rationale})
    await assert.rejects(ai('undo'),human)
    put({[io]:source.replace('box[choice]()','box[choice](1)')})
    assert.deepEqual((await ask('sync')).stale,[id])
    put({[io]:source.replace('box[choice]()','box.idle()')})
    assert.deepEqual((await ask('sync')).archived,[id])
    await assert.rejects(ai('undo'),human)
    put({[io]:source})
    await ask('sync')
    assert.equal((await dispatch(model)).id,id)
    await assert.rejects(ai('uncertainty dismiss',{id,rationale}),human)
    await assert.rejects(ai('resolutions import'),human)
    put({[cfg]:{version:1,bindings:[{id:'manual',from:io+'#relay',uncertaintyId:id,kind:'call',
      target:idle,complete:true,evidence:[io],rationale}]}})
    await assert.rejects(ai('bindings import'),human)
    await ask('uncertainty dismiss',{id,rationale})
    assert.equal((await dispatch(model)).status,'dismissed')
  }))

test('a general call cannot be used to grant a direct resource write by AI',run(files,
  async({ai,model,ask})=>{
    const {id,enclosing:from} = await dispatch(model)
    const edge = {binding:'src/store.ts#logs',kind:'write'}
    const direct = {id,rationale,...edge}
    await assert.rejects(ai('uncertainty resolve',direct),human)
    await assert.rejects(ai('uncertainty resolve',{id,rationale,supplementalFacts:{
      calls:[{from,to:idle}],accesses:[{from,...edge}]}}),human)
    assert.equal((await dispatch(model)).status,'pending')
    await ask('uncertainty resolve',direct)
    const write = (await model()).accesses.find(e=>e.uncertaintyId===id)
    assert.equal(write.provenance,'human')
    assert.equal(write.binding,edge.binding)
  }))
