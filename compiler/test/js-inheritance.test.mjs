import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {normalize,sourceIndex} from '../core/facts.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool = new WorkerPool()
test.after(()=>pool.close())
const base='src/base.ts', middle='src/adapter.ts', derived='src/session.ts', entry='src/door.ts'
const files = {
  [base]:`export default abstract class Buffer<T> {
    #rows=0
    append(row:T){this.#rows++}
  }`,
  [middle]:`import Base from './base'; export class Adapter<T> extends Base<T> {}`,
  [derived]:`import {Adapter as Parent} from './adapter'
    export class Channel extends Parent<number> {
      constructor(){super();this.cache=new Map()}
      snapshot(){return this.cache}
    }`,
  'src/router.ts':`export {Channel as Port} from './session'`,
  [entry]:`import {Port} from './router'; class Door {
    #out=new Port()
    deliver(){this.#out.append(5)}
  }`
}
const method = base+'#append@1', start = entry+'#deliver@1', target = base+'#Buffer.private:rows'
const invoke = facts=>facts.uncertainties.find(u=>u.reason.expression==='this.#out.append(5)')
function check(initial,body) {
  return fixture(initial,async(root,put)=>{
    const run = (cmd,args={})=>pool.run(()=>bus.dispatch(cmd,args,{root}))
    const sync = async(changes={},cold=false)=>{
      put(changes)
      const result = await run('sync')
      const {facts} = await run('facts')
      assert.deepEqual(facts.parseErrors,[])
      if (cold) assert.equal(result.factsSha,(await run('sync',{full:true})).factsSha)
      return {...result,facts}
    }
    const effects = (view='possible')=>run('effects',{start,kind:'write',view})
    await body({...await sync(),run,sync,effects})
  })
}

test('an exact inherited instance member supplies an open route through local and imported types',async()=>{
  for (const local of [false,true]) {
    const source = local ? {[entry]:`class Base { #rows=new Set(); append(row){ this.#rows.add(row) } }
      class Inner extends Base {}
      class Port extends Inner {}
      class Door { #out=new Port(); deliver(){this.#out.append(5)} }`} : files
    await check(source,async({facts,effects,run})=>{
      const u = invoke(facts), flow = u.evidence.flow
      assert.equal(u.evidence.candidateSetClosed,false)
      assert.equal(flow.open,true)
      assert.equal(flow.declared,true)
      assert.deepEqual(flow.targets,[local ? entry+'#append@1' : method])
      assert.deepEqual(flow.steps.map(s=>s.file),local ? [entry,entry,entry] : [derived,middle,base])
      assert(flow.steps.every(s=>s.kind==='store' && s.selected))
      for (const owner of local ? ['Port','Inner','Base'].map(n=>entry+'#'+n) :
        [derived+'#Channel',middle+'#Adapter',base+'#Buffer']) assert(flow.origins.includes(owner))
      assert(!facts.calls.some(c=>c.from===start))
      assert(!Object.keys(facts.exports).some(k=>k.includes('append') || local))
      const possible = await effects()
      assert.equal(possible.truth,'unknown')
      assert.deepEqual(possible.items.map(i=>i.binding),[local ? entry+'#Base.private:rows' : target])
      assert.equal((await effects('confirmed')).total,0)
      const {context} = (await run('bindings context',{ids:[u.id]})).items[0]
      assert(context.sources.some(s=>s.symbol===flow.targets[0]))
    })
  }
})

test('declared overrides stop fallback, including accessors, fields and unknown computed keys',()=>
  check(files,async({sync,effects})=>{
    for (const body of [
      'append(value){}', 'get append(){return fn}', 'append=fn', 'declare append:unknown',
      '[dynamic](){}','constructor(){super();this.append=fn}', 'constructor(){super();return proxy}',
      'append(value:number):void; append(value:any){}'
    ]) {
      const {facts} = await sync({[middle]:files[middle].replace('{}','{'+body+'}')})
      const flow = invoke(facts).evidence.flow
      assert(!flow?.targets.includes(method),body)
      assert.equal((await effects()).total,0,body)
      if (body==='append(value){}') assert.deepEqual(flow.targets,[middle+'#append@1'])
    }
    const {facts} = await sync({[middle]:files[middle].replace('{}','{ static append(v){} }')})
    assert.deepEqual(invoke(facts).evidence.flow.targets,[method])
  }))

test('cycles, unresolved imports and inexact class providers cannot supply an inherited body',()=>
  check(files,async({sync,effects})=>{
    for (const change of [
      {[base]:`import {Channel} from './session'; export default class Buffer extends Channel {
        #rows=new Set();append(row){this.#rows.add(row)} }`},
      {[base]:'export default function Buffer(){}'},
      {[middle]:files[middle].replace('./base','./missing')},
      {[middle]:files[middle].replace('Base<T>','mixin(Base)')},
      {[middle]:files[middle].replace('export class','@decorate export class')},
      {[middle]:files[middle].replace('import Base','import type Base')}
    ]) {
      const {facts} = await sync({...files,...change})
      assert(!invoke(facts).evidence.flow?.targets.length,JSON.stringify(change))
      assert.equal((await effects()).total,0)
    }
  }))

test('constructor replacement and patches in a third module invalidate a reviewed inherited route',async()=>{
  const patch = 'src/install.ts'
  for (const change of [
    {[patch]:`import {Adapter} from './adapter'; Adapter.prototype.append=other`},
    {[patch]:`import {Port} from './router'; Object.defineProperty(Port.prototype,'append',desc)`},
    {[patch]:`import Base from './base'; Base.prototype[name]=other`},
    {[base]:files[base]+'\nBuffer.prototype.append=other'},
    {[middle]:files[middle].replace('{}','{constructor(){super();return proxy}}')},
    {[middle]:files[middle].replace('{}','{constructor(){super();prepare(this)}}')}
  ]) await check(files,async({facts,run,sync,effects})=>{
    const {id} = invoke(facts)
    await run('uncertainty resolve',{id,to:method,rationale:'Observed this specific implementation.'})
    assert.equal((await effects('confirmed')).truth,'true')
    assert.deepEqual((await sync({[middle]:files[middle]+' // whitespace'})).stale,[])
    const changed = await sync(change,true)
    assert(changed.stale.includes(id),JSON.stringify(change))
    assert.equal((await effects('confirmed')).total,0)
    if (!change[middle]?.includes('prepare')) assert(!invoke(changed.facts).evidence.flow?.targets.includes(method))
    await sync({...files,[patch]:''})
    assert.equal((await run('uncertainty inspect',{id})).uncertainty.status,'stale')
  })
})

test('a provisional allocation depends on ancestor descriptors and independent prototype writers',async()=>{
  const patch = 'src/change.ts'
  for (const edit of [
    {[base]:files[base].replace('#rows','set cache(v){ audit(v) }\n    #rows')},
    {[base]:files[base]+`\nObject.defineProperty(Buffer.prototype,'cache',{set(v){ audit(v) }})`},
    {[patch]:`import Provider from './base'; Object.defineProperty(Provider.prototype,'cache',{set(v){audit(v)}})`},
    {[patch]:`import {Adapter} from './adapter'; Adapter.prototype[key]=alternate`},
    {[patch]:`import {Channel} from './session'; Channel.prototype.cache=alternate`}
  ]) await check(files,async({facts,run,sync})=>{
    const from=derived+'#snapshot@1', binding=derived+'#Channel.cache'
    const {id}=facts.uncertainties.find(u=>u.enclosing===from && u.subject.effectBound==='may-read')
    const read = ()=>run('effects',{start:from,binding,kind:'read',view:'confirmed'})
    await run('uncertainty resolve',{id,rationale:'Reviewed the deployed property.',supplementalFacts:{
      accesses:[{from,binding,kind:'read'}]}})
    assert.equal((await read()).total,1)
    const unrelated = await sync({[base]:files[base]+'\n',
      [patch]:`import Base from './base'; Base.prototype.unrelated=alternate`})
    assert.deepEqual(unrelated.stale,[])
    const result = await sync(edit,true)
    assert(result.stale.includes(id),JSON.stringify(edit))
    assert.equal((await read()).total,0)
  })
})

test('the host accepts one anchored class relation and derives the slot seal itself',()=>{
  const plugin = {id:'lang-demo',manifest:{kind:'language'}}
  const file='src/link.demo', source=sourceIndex({[file]:'root\nsub : root\n  state'})
  const point=(line,end=line)=>({file,line,column:1,end})
  const owner=file+'#Sub', base=file+'#Root', name=file+'#Sub.jobs'
  const link={...point(2),owner,base,except:[],slots:[name]}
  const accept=(bases,extra={})=>{
    const symbols=[{...point(1),id:base,name:'Root',kind:'type'},
      {...point(2,3),id:owner,name:'Sub',kind:'type'},
      {...point(3),id:name,name:'Sub.jobs',kind:'state',
        slot:{owner:'Sub',member:'jobs',kind:'collection',provisional:true,...extra}}]
    return normalize(plugin,{symbols,anchors:[],syntax:{scopes:{},bases}},
      source,new Map(symbols.map(s=>[s.id,s])),'demo')
  }
  accept([link])
  accept([{...link,base:'src/external.demo#Root',imported:true}])
  assert.throws(()=>accept([link,link]),{code:'PLUGIN_CONTRACT'})
  for (const change of [{owner:name},{base:name},{base:owner},{base:'elsewhere#Root'},
    {imported:true},{...point(1)},{slots:[base]},{except:['ok','ok']}])
    assert.throws(()=>accept([{...link,...change}]),{code:'PLUGIN_CONTRACT'})
  assert.throws(()=>accept([link],{basis:'f'.repeat(64)}),{code:'PLUGIN_CONTRACT'})
})

const service = 'class Sender { deliver(cb){ cb() } }'
const routes = `
  const red=new Set(), blue=new Set()
  function save(){red.add(1)}
  function announce(){blue.add(1)}
  class Router {
    #out=new Sender()
    first(){this.#out.deliver(save)}
    second(){this.#out.deliver(announce)}
    unknown(input){this.#out.deliver(input)}
  }`
const client = "import {Sender} from './adapter';"+routes
const parent = 'export class Parent { deliver(cb){ cb() } }'
const inherits = "import {Parent} from './base'; export class Sender extends Parent {}"

test('callback inputs through declared instance members stay on their own invocation, including after review',async()=>{
  for (const [provider,project] of [
    [entry,{[entry]:service+routes}],
    [middle,{[entry]:client,[middle]:'export '+service}],
    [base,{[entry]:client,[middle]:inherits,[base]:parent}]
  ]) await check(project,async({facts,run,sync})=>{
    const relay = provider+'#deliver@1'
    const callback = facts.uncertainties.find(u=>u.reason.expression==='cb()')
    const dispatch = facts.uncertainties.find(u=>u.reason.expression==='this.#out.deliver(save)')
    const flow = callback.evidence.flow
    assert.deepEqual(flow.parameter,{owner:relay,index:0})
    assert(flow.steps.every(s=>s.kind==='argument' && s.conditional && s.to===relay))
    assert(!facts.calls.some(c=>c.to===relay || c.from===relay))
    const writes = async (which,view='possible')=>{
      const result = await run('effects',{start:entry+'#'+which+'@1',kind:'write',view})
      return result.items.map(i=>i.binding.split('#')[1]).sort()
    }
    assert.deepEqual(await writes('first'),['red'])
    assert.deepEqual(await writes('second'),['blue'])
    assert.deepEqual(await writes('unknown'),['blue','red'])
    assert.deepEqual(await writes('first','confirmed'),[])
    await run('uncertainty resolve',{id:dispatch.id,to:relay,rationale:'Observed the provider.'})
    assert.deepEqual(await writes('first'),['red'])
    assert.deepEqual(await writes('first','confirmed'),[])
    await run('uncertainty dismiss',{id:callback.id,rationale:'Test the lifetime of this judgment.'})
    const changed = await sync({[entry]:project[entry].replace('deliver(save)','deliver(announce)')},true)
    assert(changed.stale.includes(callback.id))
    assert.deepEqual(await writes('first'),['blue'])
    assert.deepEqual(await writes('first','confirmed'),[])
  })
})

test('a replacement removes the former method’s argument source and expires the downstream decision',()=>
  check({[entry]:client,[middle]:inherits,[base]:parent},async({facts,run,sync})=>{
    const getCallback=f=>f.uncertainties.find(u=>u.reason.expression==='cb()')
    const {id,evidence}=getCallback(facts)
    assert(evidence.flow.origins.includes(middle+'#Sender'))
    await run('uncertainty dismiss',{id,rationale:'Inspect downstream invalidation.'})
    const reviewed = await sync({[middle]:inherits+'\n // no semantic change'},true)
    assert(!reviewed.stale.includes(id))
    const patch = 'src/update.ts'
    const changed = await sync({[patch]:`import {Sender} from './adapter'; Sender.prototype.deliver=other`},true)
    assert(changed.stale.includes(id))
    assert(!getCallback(changed.facts).evidence.flow?.targets.length)
    const restored = await sync({[patch]:''},true)
    assert.deepEqual(getCallback(restored.facts).evidence.flow.targets,evidence.flow.targets)
    assert.equal((await run('uncertainty inspect',{id})).uncertainty.status,'stale')
  }))

test('an unselected member, static method or chained call cannot supply an instance argument',()=>
  check({[base]:parent,[middle]:inherits,[entry]:client.slice(0,client.indexOf('    first'))+`
    a(){this.#out[key](save)}
    b(){Sender.deliver(save)}
    c(){this.#out.deliver()(announce)}
    d(xs){this.#out.deliver(...xs,save)}
    e(){this.#out.deliver.call(other,save)}
  }`},async({facts})=>{
    const cb = facts.uncertainties.find(u=>u.reason.expression==='cb()')
    assert(!cb.evidence.flow?.targets.length)
  }))
