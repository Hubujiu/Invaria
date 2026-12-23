import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const variants=['default','alternate'],config='invaria.bindings.json'
const run=(files,body)=>()=>fixture({'invaria.analysis.json':{ecmascript:{variants:{alternate:{}}}},...files},
  async(root,put)=>{
    const votes=[]
    const analysts=Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,analyze(context){
      votes.push({id,context})
      const targets=context.issue.evidence.flow.targets
      return {effect:'call',targets,evidence:targets,complete:true,rationale:'Checked the known callback implementation.'}
    }}]))
    const ask=(cmd,args={})=>pool.run(()=>bus.dispatch(cmd,args,{root,analysts,actor:'human'}))
    const sync=async(changes={},args={})=>{put(changes);return ask('sync',args)}
    const model=async variant=>(await ask('model',{variant})).model
    const facts=async variant=>(await ask('facts',{variant})).facts
    const approve=async bindingIds=>{
      const opts=bindingIds?{bindingIds}:{}
      const {generationId,reviewDigest}=await ask('bindings preview',opts)
      return ask('bindings import',{...opts,generationId,reviewDigest})
    }
    const full=async()=>{
      const current=()=>Promise.all(variants.map(async v=>[await model(v),await facts(v)]))
      const before=await current()
      await sync({},{full:true})
      assert.deepEqual(await current(),before)
    }
    await sync({},{initFromRepo:!!files['invaria.json']})
    await body({ask,sync,model,facts,approve,full,votes})
  })
const language=file=>file.split('.').at(-1)
const profile={default:'src/profile/normal.ts',alternate:'src/profile/other.ts'}
const sources={
  'src/Task.java':`import java.util.*;
class Task {
  static final Map<Integer,Integer> amount = new HashMap<>();
  static void save(){amount.put(1,42);}
  static void forward(Runnable cb){cb.run();}
  static void dispatch(){forward(Task::save);}
}`,
  'src/t.go':`package task
var Amount int
func Save(){Amount=42}
func Forward(cb func()){cb()}
func Dispatch(){Forward(Save)}`,
  'src/Task.cs':`using System;
public class Task {
  public static int amount;
  public static void Save(){amount=42;}
  public static void Forward(Action cb){cb();}
  public static void Dispatch(){Forward(Save);}
}`,
  'src/t.ts':`export const amount = new Map()
export function save(){amount.set(1,42)}
export function forward(cb:()=>void){cb()}
export function dispatch(){forward(save)}`,
  'src/t.js':`export const amount = new Map()
export function save(){amount.set(1,42)}
export function forward(cb){cb()}
export function dispatch(){forward(save)}`,
  'src/t.py':`amount={}
def save(): amount[0]=42
def forward(cb): cb()
def dispatch(): forward(save)`
}
const added={
  'src/t.ts':sources['src/t.ts']+'\nexport function external(input:()=>void){forward(input)}',
  'src/t.py':sources['src/t.py']+'\ndef external(input): forward(input)',
  'src/Task.java':sources['src/Task.java'].replace(/}$/, '  static void external(Runnable input){forward(input);}\n}')
}
const policy={modules:{profiles:'src/profile'},entities:{}}
for(const file of Object.keys(sources)){
  const owner=language(file)
  policy.modules[owner]=[file]
  policy.entities[owner]={owner,binding:file+'#'+(owner==='go'?'Amount':'amount'),
    public:['cs','go'].includes(owner)?['Dispatch']:['dispatch']}
}
const profiles={[profile.default]:"export const permit='local'",[profile.alternate]:"export const permit='remote'"}
function readers(votes,id){
  const pair=votes.filter(v=>v.context.issue.id===id)
  assert.deepEqual(pair.map(v=>v.id).sort(),['proposer','reviewer'])
  assert.deepEqual(pair[0].context,pair[1].context)
  return pair[0].context
}

test('Build-specific evidence and new callers independently expire approvals in a six-language repository',run({
  ...sources,...profiles,'invaria.json':policy
},async({ask,sync,model,facts,approve,full,votes})=>{
  const jobs=(await ask('bindings context',{limit:32})).items.map(item=>item.context)
  assert.equal(new Set(jobs.map(c=>c.issue.id)).size,12)
  const rules=jobs.map(({variant,issue:u})=>({
    id:'review.'+u.id,variant,uncertaintyId:u.id,from:u.enclosing,kind:'call',targets:u.evidence.flow.targets,
    evidence:[...u.evidence.flow.targets,profile[variant]+'#permit'],complete:true,
    rationale:'Checked the callback permitted by this build profile.'
  }))
  const alternate=rules.filter(r=>r.variant==='alternate')
  const affected=rules.filter(r=>Object.hasOwn(added,r.from.split('#')[0]))
  assert.equal(alternate.length,6)
  assert.equal(affected.length,6)
  async function verify(stale=[]){
    for(const variant of variants){
      const m=await model(variant),f=await facts(variant)
      assert(!m.diagnostics.some(d=>['BINDING','ENTRY','PARSE_ERROR'].includes(d.rule)))
      for(const r of rules.filter(r=>r.variant===variant)){
        const u=m.uncertainties.find(u=>u.id===r.uncertaintyId)
        const lost=stale.includes(r),entity=language(u.site.file),e=policy.entities[entity]
        assert.equal(u.status,lost?'stale':'resolved')
        assert.deepEqual(u.evidence.flow.targets,r.targets)
        assert(!f.calls.some(c=>c.from===r.from))
        assert.deepEqual(m.calls.filter(c=>c.uncertaintyId===u.id).map(c=>c.to),lost?[]:r.targets)
        const start=u.site.file+'#'+e.public[0]
        const result=await ask('effects',{variant,start,kind:'write',view:'confirmed'})
        const route=await ask('route',{variant,entity})
        assert.deepEqual(result.items.map(i=>i.binding),lost?[]:[e.binding])
        assert.equal(route.connected,!lost)
        for(const q of [result,route]){
          assert.equal(q.truth,lost?'unknown':'true')
          assert.equal(q.staticTruth,'unknown')
        }
        if(!lost)assert.deepEqual(result.items[0].assumptions,[u.id])
      }
    }
  }
  async function reanalyze(changes,expected,mixed){
    votes.length=0
    const result=await sync(changes,{reanalyze:true})
    assert.deepEqual(result.stale.sort(),expected.map(r=>r.uncertaintyId).sort())
    assert.equal(result.reanalysis.written,false)
    assert.deepEqual(result.reanalysis.counts,{partial:expected.length})
    assert(result.reanalysis.items.every(i=>i.manual))
    assert.equal(votes.length,expected.length*2)
    for(const r of expected){
      const c=readers(votes,r.uncertaintyId)
      assert.equal(c.variant,r.variant)
      const raw=(await facts(r.variant)).uncertainties.find(u=>u.id===r.uncertaintyId)
      assert.deepEqual(c.issue.evidence,raw.evidence)
      if(mixed){
        assert.equal(raw.evidence.flow.unboundInputs,true)
        assert(raw.evidence.flow.inputGaps.length)
        assert(c.sources.some(s=>s.symbol===raw.site.file+'#external'))
      }
    }
    await verify(expected)
    await full()
  }
  await sync({[config]:{version:1,bindings:rules}})
  await approve()
  await verify()
  await reanalyze({[profile.alternate]:"export const permit='changed'"},alternate,false)
  await sync(profiles)
  await verify(alternate)
  await approve(alternate.map(r=>r.id))
  await reanalyze(added,affected,true)
  await assert.rejects(ask('bindings preview'),{code:'INVALID_RESOLUTION'})
  await sync(sources)
  await verify(affected)
  await full()
}))

const storage='src/storage.ts',bridge='src/bridge.ts',request='src/request.ts'
const client=`import {bridge} from './bridge'
import {save} from './storage'
export function external(input, enabled){bridge(enabled?save:input)}`
test('An omitted transfer behind a relay stays visible to both readers and expires a partial draft',run({
  [storage]:`export const blue=new Map()
export function save(){blue.clear()}
export function forward(cb:()=>void){cb()}`,
  [bridge]:`import {forward,save} from './storage'
export function known(){forward(save)}
export function bridge(cb){forward(cb)}`,
  [request]:client
},async({ask,sync,model,facts,approve,full,votes})=>{
  const variant='alternate'
  const original=await facts(variant)
  const lookup=m=>m.uncertainties.find(u=>u.enclosing===storage+'#forward')
  const {id,evidence}=lookup(original)
  const external=request+'#external',ids=[id]
  const gap=evidence.flow.inputGaps.find(g=>g.from===external)
  assert.equal(gap.owner,bridge+'#bridge')
  assert(!evidence.flow.steps.some(s=>s.from===external))
  const show=async status=>{
    const m=await model(variant)
    assert.equal(lookup(m).status,status)
    assert.equal(lookup(await model('default')).status,'pending')
    assert(!m.calls.some(c=>c.uncertaintyId===id))
    const q=await ask('effects',{variant,start:external,kind:'write',view:'confirmed'})
    assert.deepEqual(q.items,[])
    assert.equal(q.complete,false)
    assert.equal(q.truth,'unknown')
  }
  const draft=await ask('bindings generate',{ids})
  assert.deepEqual(draft.counts,{partial:1})
  assert(draft.items[0].rule.evidence.includes(external))
  const context=readers(votes,id)
  assert.deepEqual(context.issue.evidence,evidence)
  assert(context.sources.some(s=>s.symbol===external&&s.text.includes('enabled?save:input')))
  await show('pending')
  await approve(draft.generated)
  await show('partial')
  assert.deepEqual(await facts(variant),original)
  votes.length=0
  const edit=await sync({[request]:client.replace('enabled?save:input','enabled?input:save')},{reanalyze:true})
  assert.deepEqual(edit.stale,ids)
  assert.deepEqual(edit.reanalysis.counts,{partial:1})
  const changed=readers(votes,id)
  assert(changed.sources.some(s=>s.symbol===external&&s.text.includes('enabled?input:save')))
  assert.deepEqual(changed.issue.evidence.flow.targets,evidence.flow.targets)
  assert.notEqual(changed.issue.evidence.flow.digest,evidence.flow.digest)
  await show('stale')
  await sync()
  await show('stale')
  await full()
}))

const worker='src/service/worker.ts',local='src/service/local.ts',remote='src/archive/save.ts'
const api='src/api/request.ts',idle='src/control/ignored.ts',start='src/service/start.ts'
const paths=(target,writer)=>({paths:{'@target':[target],'@writer':[writer]}})
const analysis=target=>({'invaria.analysis.json':{
  ecmascript:{...paths(target,local),variants:{alternate:paths(worker,remote)}}
}})
test('Repointing a client import expires the affected build without changing either same-named writer',run({
  ...analysis(idle),
  [worker]:'export function dispatch(cb:()=>void){cb()}',
  [start]:`import {save} from '@writer'
import {dispatch} from './worker'
export function start(){dispatch(save)}`,
  [local]:'export const local=new Map(); export function save(){local.clear()}',
  [remote]:'export const remote=new Map(); export function save(){remote.clear()}',
  [idle]:'export function dispatch(cb:()=>void){return 0}',
  [api]:"import {dispatch} from '@target'; export function request(input){dispatch(input)}",
  'invaria.json':{
    modules:{service:'src/service',archive:'src/archive',control:'src/control',api:'src/api'},
    entities:{local:{binding:local+'#local',owner:'service',public:['start','dispatch']},
      remote:{binding:remote+'#remote',owner:'archive',public:['save']}}
  }
},async({ask,sync,model,approve,full,votes})=>{
  const find=m=>m.uncertainties.find(u=>u.enclosing===worker+'#dispatch')
  const sites=await Promise.all(variants.map(async v=>find(await model(v))))
  const jobs=(await ask('bindings context',{ids:sites.map(u=>u.id)})).items
  const rules=sites.map((u,i)=>{
    const writer=i?remote:local,variant=variants[i],target=writer+'#save'
    const c=jobs.find(j=>j.context.variant===variant).context
    assert.deepEqual(c.issue.evidence.flow.targets,[target])
    assert(c.sources.some(s=>s.symbol===target))
    assert(!c.sources.some(s=>s.file===(i?local:remote)))
    assert.equal(c.sources.some(s=>s.file===api),i===1)
    return {id:'writer.'+variant,variant,from:u.enclosing,uncertaintyId:u.id,
      kind:'call',target,evidence:[target],complete:!i,rationale:'Reviewed the writer imported by this build.'}
  })
  await sync({[config]:{version:1,bindings:rules}})
  await approve()
  const alternate=await model('alternate')
  assert.equal(find(alternate).status,'partial')
  const effect=(from,variant,view='confirmed')=>ask('effects',{start:from,kind:'write',variant,view})
  const client=api+'#request',entry=start+'#start'
  assert.deepEqual((await effect(entry,'default')).items.map(i=>i.binding),[local+'#local'])
  assert.equal((await effect(client,'default')).truth,'false')
  assert.deepEqual((await effect(entry,'alternate','possible')).items.map(i=>i.binding),[remote+'#remote'])
  const changed=await sync(analysis(worker),{reanalyze:true})
  assert.deepEqual(changed.stale,[sites[0].id])
  assert.deepEqual(changed.reanalysis.counts,{partial:1})
  const context=readers(votes,sites[0].id)
  assert(context.sources.some(s=>s.file===api))
  assert.deepEqual(context.issue.evidence.flow.targets,[local+'#save'])
  assert.equal(context.issue.evidence.flow.unboundInputs,true)
  assert.deepEqual(await model('alternate'),alternate)
  assert.equal((await effect(client,'default')).truth,'unknown')
  assert.deepEqual((await effect(entry,'default')).items,[])
  await assert.rejects(ask('bindings preview'),{code:'INVALID_RESOLUTION'})
  await full()
  await sync(analysis(idle))
  assert.equal(find(await model('default')).status,'stale')
  assert.equal((await effect(client,'default')).truth,'false')
  assert.deepEqual(await model('alternate'),alternate)
  await full()
}))
