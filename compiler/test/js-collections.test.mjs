import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {parse} from '../plugins/builtin/languages/ecmascript/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/ledger.ts'
const id = name=>file+'#'+name
const slot = path=>id('Ledger.private:box.'+path)
const fields = ['Map','Set','Array','WeakMap','WeakSet']
function scenario(input,check) {
  return fixture(typeof input==='string'?{[file]:input}:input,async(root,put)=>{
    const run = (command,args={})=>bus.dispatch(command,args,{root})
    const facts = async()=>(await run('facts')).facts
    const refresh = async changes=>{
      put(changes)
      const edit = await run('sync')
      const current = await facts()
      assert.deepEqual(current.parseErrors,[])
      assert.equal(edit.factsSha,(await run('sync',{full:true})).factsSha)
      return {edit,current}
    }
    await run('sync')
    const current = await facts()
    assert.deepEqual(current.parseErrors,[])
    return check({current,run,refresh,put})
  })
}
function issue(facts,expression) {
  const issues = facts.uncertainties.filter(u=>u.reason.expression===expression)
  assert.equal(issues.length,1,expression)
  assert.equal(issues[0].evidence.candidateSetClosed,false)
  return issues[0]
}
function method(facts,expression,target,kind,name) {
  const u = issue(facts,expression)
  assert.equal(u.subject.effectBound,'may-call')
  assert.equal(u.evidence.flow.role,'receiver')
  assert.deepEqual(u.evidence.flow.effects,[{target,kind,method:name}])
  return u
}

test('literal members keep their own source positions, identities, aliases and native protocols',()=>
  scenario(`class Ledger {
    #box = {
      byKey: new Map(),
      ready: new Set(),
      nested: {ready: [], links:new WeakMap(), visited:new WeakSet()}
    }
    constructor(key) { Object.defineProperty(this,key,{value:0}) }
    add(k,v){
      const store = this.#box
      const {ready: queue, nested: {ready: waiting}}=store
      store.byKey.set(k,v)
      queue.add(v)
      waiting.push(v)
      this.#box.nested.links.get(k)
      this.#box.nested.visited.has(k)
    }
    read(){
      const {ready}=this.#box
      return [this.#box.ready.size,...ready]
    }
    expose(){const holder=this.#box; pass(holder); return holder.byKey}
  }`,async({current:f,run})=>{
    assert.deepEqual(f.accesses,[])
    const leaves = f.symbols.filter(s=>fields.includes(s.protocol))
    assert.deepEqual(leaves.map(s=>[s.line,s.slot.owner,s.slot.member,s.protocol]),[
      [3,'Ledger','byKey','Map'],[4,'Ledger','ready','Set'],[5,'Ledger','ready','Array'],
      [5,'Ledger','links','WeakMap'],[5,'Ledger','visited','WeakSet']])
    for (const [expr,name,kind,op] of [
      ['store.byKey.set(k,v)','byKey','write','set'],['queue.add(v)','ready','write','add'],
      ['waiting.push(v)','nested.ready','write','push'],['this.#box.nested.links.get(k)','nested.links','read','get'],
      ['this.#box.nested.visited.has(k)','nested.visited','read','has']
    ]) method(f,expr,slot(name),kind,op)
    for (const expr of ['this.#box.ready.size','...ready']) {
      const u = issue(f,expr)
      assert.equal(u.subject.effectBound,'may-read')
      assert.deepEqual(u.evidence.flow.targets,[slot('ready')])
    }
    const view = start=>run('effects',{start:id(start+'@1'),view:'possible'})
    assert.equal((await view('expose')).total,0)
    assert.equal((await view('read')).total,1)
    const result = await view('add')
    assert.equal(result.counts.confirmed,0)
    assert.equal(result.total,5)
    assert(result.items.every(item=>item.truth==='unknown' && item.slot.kind==='collection'))
  }))

test('a projected argument survives forwarding, destructuring, recursion and an ordinary result',()=>
  scenario(`
    function get({byKey: table},key){return table.get(key)}
    function relay(this:void,k,box,again) {
      if (again) return relay(k,box,false)
      return get(box.nested,k)
    }
    function select({nested: {byKey: table}}){return table}
    function wrong({other}){other.get(0)}
    class Ledger {
      #box={byKey:new Map(), nested:{byKey:new Map(), other:new Set()}}
      query(k){return relay(k,this.#box,true)}
      save(k,v){const result=select(this.#box);result.set(k,v)}
      test(){wrong(this.#box.nested)}
    }`,async({current:f,run})=>{
    const table = slot('nested.byKey')
    const lookup = method(f,'table.get(key)',table,'read','get')
    assert.equal(lookup.evidence.flow.steps.filter(s=>s.kind==='argument').length,3)
    const write = method(f,'result.set(k,v)',table,'write','set')
    assert.deepEqual(write.evidence.flow.steps.map(s=>s.kind),['result','argument'])
    assert.equal(issue(f,'other.get(0)').evidence.flow?.effects,undefined)
    for (const [name,kind] of [['query','read'],['save','write']]) {
      const result = await run('effects',{start:id(name+'@1'),view:'possible'})
      assert.deepEqual(result.items.map(i=>[i.binding,i.kind]),[[table,kind]])
    }
    assert.deepEqual(f.accesses,[])
  }))

test('an immutable alias or constant key addresses one leaf, never the enclosing object',()=>
  scenario(`
    function patched(state){state.groups=other;state.groups.rows.push(2)}
    function changed({groups: {rows}}){rows.push=noop;rows.push(3)}
    class Ledger {
      #box={table:new Map(),groups:{rows:[]}}
      run(k){
        const name='table'
        this.#box[name].set(k,1)
        const map=this.#box.table, rows=this.#box.groups.rows
        rows[0]=k
        patched(this.#box)
        changed(this.#box)
        return map.size
      }
    }`,({current:f})=>{
    method(f,'this.#box[name].set(k,1)',slot('table'),'write','set')
    for (const [expression,member] of [['map.size','table'],['rows[0]=k','groups.rows']])
      assert.deepEqual(issue(f,expression).evidence.flow.targets,[slot(member)])
    for (const expression of ['state.groups.rows.push(2)','rows.push(3)'])
      assert.equal(issue(f,expression).evidence.flow?.effects,undefined)
    assert.deepEqual(f.accesses,[])
  }))

test('a chained lookup and mutation use distinct receivers and require a concrete stored container',()=>
  scenario(`
    class Ledger {
      #box={byKey:new Map(), group:new Set()}
      put(){this.#box.byKey.set(1,this.#box.group)}
      add(v){this.#box.byKey.get(1).add(v)}
      bad(v){this.#box.byKey.get('1').add(v)}
      unknown(v){this.#box.byKey.get(1).push(v)}
      list(){return this.#box.byKey.values()}
    }`,async({current:f,run})=>{
    const map=slot('byKey'), group=slot('group')
    method(f,'this.#box.byKey.get(1).add(v)',group,'write','add')
    method(f,'this.#box.byKey.values()',map,'read','values')
    assert.equal(issue(f,"this.#box.byKey.get('1').add(v)").evidence.flow?.effects,undefined)
    assert.equal(issue(f,'this.#box.byKey.get(1).push(v)').evidence.flow?.effects,undefined)
    for (const [name,pairs] of [['add',[[map,'read'],[group,'write']]],['bad',[[map,'read']]],
      ['unknown',[[map,'read']]],['put',[[map,'write']]]]) {
      const result = await run('effects',{start:id(name+'@1'),view:'possible'})
      assert.equal(result.counts.confirmed,0)
      assert.deepEqual(result.items.map(i=>[i.binding,i.kind]).sort(),pairs.sort())
    }
  }))

test('shadowing, replacement, collisions and computed selectors cannot supply native methods',()=>{
  for (const [init,patch,use] of [
    ['{rows:new Map()}','this.#box.rows = external','this.#box.rows.clear()'],
    ['{rows:new Map()}','this.#box = external','this.#box.rows.clear()'],
    ['{rows:new Map()}','const {rows}=this.#box; rows.clear = external','this.#box.rows.clear()'],
    ['{rows:new Map()}','Object.defineProperty(this.#box.rows,"clear",desc)','this.#box.rows.clear()'],
    ['{rows:new Map()}','this.#box[key]=external','this.#box.rows.clear()'],
    ['{rows:new Map()}','Map.prototype.clear=external','this.#box.rows.clear()'],
    ['{rows:new Map()}','let copy=this.#box.rows; copy=other','copy.clear()'],
    ['{rows:new Map()}','const {rows: alias=other}=this.#box','alias.clear()'],
    ['{rows:new Map()}','const {clear}=this.#box.rows','clear()'],
    ['{rows:new Map()}','','this.#box[key].clear()'],
    ['{rows:new Map()}','','this.#box.rows.set(key)'],
    ['{rows:new Map()}','','this.#box.rows.add(key)'],
    ['{rows:new Map(),rows:other}','','this.#box.rows.clear()'],
    ['{rows:new Map(),...other}','','this.#box.rows.clear()'],
    ['{rows:new Map(),[(key)]:other}','','this.#box.rows.clear()'],
    ['{rows:new UserMap()}','','this.#box.rows.clear()']
  ]) {
    const text = `class Ledger { #box=${init}; run(key){${patch};${use}} }`
    const ir = parse({files:{[file]:text},paths:[file],options:{},virtualStubs:{}}).byFile[file]
    assert.deepEqual(ir.parseErrors,[])
    assert.deepEqual(ir.accesses,[])
    assert.equal(ir.syntax.flow?.some(r=>r.kind==='receiver' && r.method) ?? false,false,text)
  }
})

test('changing a nested provider invalidates a reviewed selection without changing its consumer',()=>{
  const other = 'src/receive.ts', from=other+'#write', target=slot('queue')
  const source=`import {write} from './receive'
    class Ledger { #box={queue:new Set()}; run(){write(this.#box)} }`
  return scenario({[file]:source,[other]:'export function write({queue}){queue.add(1)}'},
    async({current,run,refresh,put})=>{
      const u=method(current,'queue.add(1)',target,'write','add')
      put({'invaria.bindings.json':{version:1,bindings:[{id:'queue',from,target,expression:'queue.add(1)',
        kind:'write',evidence:[from],complete:false,rationale:'The fixture controls the selected queue.'}]}})
      await run('sync')
      const {generationId,reviewDigest}=await run('bindings preview')
      await run('bindings import',{generationId,reviewDigest})
      const {edit,current:changed}=await refresh({[file]:source.replace('new Set()','new Map()')})
      assert.deepEqual(edit.stale,[u.id])
      const now=issue(changed,'queue.add(1)')
      assert.notEqual(now.evidence.flow.digest,u.evidence.flow.digest)
      assert.equal(now.evidence.flow.effects,undefined)
      assert.equal((await run('effects',{start:from,view:'possible'})).total,0)
    })
})

test('an imported constructor selects only its instance implementation through a re-export',()=>{
  const provider='src/io.ts', alias='src/export.ts'
  const code=`import {writeFileSync} from 'node:fs'
    export class Disk {
      #path='file'
      send(value){writeFileSync(this.#path,value)}
      static send(value){}
    }
    export class Shadow {send(value){}}
    export class Changed {send(value){}}
    Changed.prototype.send=noop`
  const use=`import {Service as Port} from './export'
    class Gateway {
      #port = new Port()
      save(v){this.#port.send(v)}
      staticOnly(v){Port.send(v)}
    }`
  const reexport = cls=>"export {"+cls+" as Service} from './io'"
  return scenario({[file]:use,[provider]:code,[alias]:reexport('Disk')},async({current:f,run,refresh})=>{
    const start=id('save@1'), target=provider+'#send@1'
    const dispatch = facts=>issue(facts,'this.#port.send(v)').evidence.flow
    assert.deepEqual(dispatch(f).targets,[target])
    assert.equal(dispatch(f).role,'invoke')
    assert(!f.calls.some(c=>c.to===target))
    assert.deepEqual(f.accesses,[])
    const result = await run('effects',{start,view:'possible'})
    assert.deepEqual(result.items.map(i=>[i.binding,i.kind]),[[provider+'#Disk.private:path::file','write']])
    assert.equal((await run('effects',{start:id('staticOnly@1'),view:'possible'})).total,0)
    const {current:changed}=await refresh({[alias]:reexport('Shadow')})
    assert.deepEqual(dispatch(changed).targets,[provider+'#send@3'])
    assert.equal((await run('effects',{start,view:'possible'})).total,0)
    const {current:patched}=await refresh({[alias]:reexport('Changed')})
    assert.equal(dispatch(patched),undefined)
    const {current:overridden}=await refresh({[alias]:reexport('Disk'),
      [file]:use+'\nObject.defineProperty(Port.prototype,"send",desc)'})
    assert.equal(dispatch(overridden).role,'receiver')
    assert.equal(dispatch(overridden).effects,undefined)
    assert.equal((await run('effects',{start,view:'possible'})).total,0)
  })
})

test('a captured default or initial fallback offers a native candidate only while the binding survives',()=>
  scenario(`
    function defaults(queue=new Set()){return key=>queue.add(key)}
    function fallback(store){store=store||new Map();return value=>store.set(1,value)}
    function coalesce(items){items??=[];return value=>items.push(value)}
    function reassigned(store){store ||= new Map();store=other;return x=>store.set(2,x)}
    function nested(store){store ||= new Map();return x=>{store=other;store.set(3,x)}}
    function different(store){store=external || new Map();return x=>store.set(4,x)}
    function fake(Map,store){store=store??new Map();return x=>store.set(5,x)}
    function conditional(store){if (flag) store=new Map();return x=>store.set(6,x)}
    function local(store){store ||= new Map();store.set(7,true)}
    function detached(store){store ||= new Map();return store.set}
    function fixed(store){store ||= new Map();store.set=noop;return x=>store.set(8,x)}
  `,({current:f})=>{
    method(f,'queue.add(key)',id('defaults.queue'),'write','add')
    method(f,'store.set(1,value)',id('fallback.store'),'write','set')
    method(f,'items.push(value)',id('coalesce.items'),'write','push')
    for (const i of [2,3,4,5,6,8])
      assert.equal(issue(f,'store.set('+i+',x)').evidence.flow?.effects,undefined)
    assert.deepEqual(f.symbols.filter(s=>s.slot).map(s=>s.name),
      ['defaults.queue','fallback.store','coalesce.items','fixed.store'])
    assert.deepEqual(f.accesses,[])
  }))

test('a captured fallback coexists with actual arguments, including a different native protocol',()=>
  scenario(`
    const supplied=new Set()
    function factory(queue=new Set()){return value=>queue.add(value)}
    function create(cache){cache ||= new Map(); return key=>cache.add(key)}
    factory(supplied)
    create(supplied)
  `,({current:f})=>{
    const flow = issue(f,'queue.add(value)').evidence.flow
    assert.deepEqual(flow.effects.map(e=>e.target),[id('factory.queue'),id('supplied')])
    assert.deepEqual(flow.steps.map(s=>s.kind).sort(),['argument','default'])
    method(f,'cache.add(key)',id('supplied'),'write','add')
    assert.deepEqual(f.accesses,[])
  }))

test('only immutable projected arguments isolate the collection for each call',()=>
  scenario(`
    function apply({q}){q.add(1)}
    function relay(state){apply(state.inner)}
    function modified(state){state.inner.q=other; apply(state.inner)}
    function fallback({q}=other){q.add(2)}
    class Ledger {
      #left={inner:{q:new Set()}}
      #right={inner:{q:new Set()}}
      #changed={inner:{q:new Set()}}
      l(){relay(this.#left)}
      r(){relay(this.#right)}
      m(){modified(this.#changed)}
      f(){fallback(this.#left.inner); fallback(this.#right.inner)}
    }
  `,async({current:f,run})=>{
    const left = id('Ledger.private:left.inner.q'), right = id('Ledger.private:right.inner.q')
    const flow = issue(f,'q.add(1)').evidence.flow
    assert.deepEqual(flow.targets,[left,right])
    assert.deepEqual(flow.parameter,{owner:id('apply'),index:'[0,"q"]'})
    const fallback = issue(f,'q.add(2)').evidence.flow
    assert.deepEqual(fallback.targets,[left,right])
    assert(!fallback.parameter)
    for (const [name,expected] of [['l',[left]],['r',[right]],['f',[left,right]]]) {
      const result = await run('effects',{start:id(name+'@1'),view:'possible',kind:'write'})
      assert.deepEqual(result.items.map(i=>i.binding).sort(),expected)
      assert.equal(result.counts.confirmed,0)
    }
  }))

test('a reviewed method expires when a constructor returns a substitute or an ancestor installs the property',async()=>{
  const ancestor='src/base.ts', provider='src/service.ts'
  const base='class Base { constructor(){} }'
  const service='class Service extends Base { #sent=0; send(){ this.#sent++ } }'
  const client='class Client { #service=new Service(); run(){this.#service.send()} }'
  const local=[base,service,client].join('\n')
  const dispatch = f=>issue(f,'this.#service.send()')
  async function replay(snapshot,changes,remote=false) {
    return scenario(snapshot,async({current:f,run,refresh})=>{
      const initial=dispatch(f), target=(remote?provider:file)+'#send@1'
      const lookup=()=>run('effects',{start:id('run@1'),kind:'write',binding:(remote?provider:file)+'#Service.private:sent'})
      assert.deepEqual(initial.evidence.flow.targets,[target])
      await run('uncertainty resolve',{id:initial.id,to:target,rationale:'The synthetic receiver is known here.'})
      assert.equal((await lookup()).truth,'true')
      const {edit,current}=await refresh(changes)
      assert.deepEqual(edit.stale,[initial.id])
      assert.equal((await run('uncertainty inspect',{id:initial.id})).uncertainty.status,'stale')
      assert.equal((await lookup()).truth,'unknown')
      const changed=dispatch(current)
      assert.notEqual(changed.evidence.flow?.digest,initial.evidence.flow.digest)
      assert(!changed.evidence.flow?.targets.includes(target))
    })
  }
  const replace = source=>source.replace('constructor(){}','constructor(){this.send=()=>{}}')
  for (const mutation of [replace(local),local.replace(base,'class Base { send=()=>{} }'),
    local.replace('extends Base {','extends Base { constructor(){return {send(){}}}'),
    local.replace('extends Base {','extends Base { constructor(){super();return new Proxy(this,{})}')])
    await replay(local,{[file]:mutation})
  const files = {[file]:"import {Service} from './service';"+client,
    [provider]:"import {Base} from './base';export "+service,[ancestor]:'export '+base}
  await replay(files,{[ancestor]:replace(files[ancestor])},true)
  await replay(files,{[ancestor]:'export class Base { send=()=>{} }'},true)
  await replay(files,{[ancestor]:'export class Base { constructor(){ return new Proxy(this,{}) } }'},true)
  await replay(files,{'src/edit.ts':"import {Service as S} from './service'; S.prototype.send=()=>{}"},true)
  await replay(files,{'src/patch.ts':"import {Service} from './service'; Object.defineProperty(Service.prototype,'send',desc)"},true)
  await replay({[file]:local.replace('class Service','export class Service')},
    {'src/patch.ts':"import {Service} from './ledger'; Service.prototype.send=noop"})
})

test('replacing a nested collection during construction expires a partial review of its former method',async()=>{
  const from=id('run@1'), target=slot('inner.rows'), expression='this.#box.inner.rows.clear()'
  const source=`class Ledger {
    #box={inner:{rows:new Map()}}
    constructor(){ prepare(this.#box) }
    run(){ this.#box.inner.rows.clear() }
  }`
  const policy = {version:1,bindings:[{id:'clear',from,target,expression,kind:'write',evidence:[from],
    complete:false,rationale:'Use the collection selected by this fixture.'}]}
  async function replay(files,changes,external=false) {
    return scenario({...files,'invaria.bindings.json':policy},async({current:f,run,refresh})=>{
      const u = method(f,expression,target,'write','clear')
      const query = ()=>run('effects',{view:'possible',kind:'write',binding:target,start:from})
      const {generationId,reviewDigest} = await run('bindings preview')
      await run('bindings import',{generationId,reviewDigest})
      assert.equal((await query()).items[0].path.at(-1).bindingId,'clear')
      const {edit,current} = await refresh(changes)
      assert.deepEqual(edit.stale,[u.id])
      assert.equal((await run('uncertainty inspect',{id:u.id})).uncertainty.status,'stale')
      const after = await query()
      assert(!after.items.some(item=>item.path.some(step=>step.bindingId)))
      assert.equal(after.counts.confirmed,0)
      if (!external) {
        assert.equal(after.total,0)
        assert.equal(issue(current,expression).evidence.flow?.effects,undefined)
      }
    })
  }
  const local = source+'\nfunction prepare(box){}'
  for (const change of [
    local.replace('prepare(this.#box)','this.#box.inner.rows.clear=noop'),
    local.replace('prepare(box){}','prepare(box){box.inner.rows.clear=noop}'),
    local.replace('run(){','run(){prepare(this.#box);').replace('prepare(box){}','prepare(box){box.inner.rows.clear=noop}'),
    local.replace('prepare(box){}','prepare(box){box.inner.rows={clear(){}}}'),
    local.replace('prepare(box){}','prepare({inner}){Object.defineProperty(inner.rows,"clear",{value:noop})}'),
    local.replace('prepare(box){}','prepare(box){swap(box.inner)} function swap(x){x.rows.clear=noop}')
  ]) await replay({[file]:local},{[file]:change})
  const helper='src/prepare.ts'
  await replay({[file]:"import {prepare} from './prepare';"+source,[helper]:'export function prepare(box){}'},
    {[helper]:'export function prepare(box){box.inner.rows.clear=noop}'},true)
})

test('a local mutation through a helper affects only subsequent uses on its own execution path',()=>
  scenario(`
    function replace(box){box.inner.rows={clear(){}}}
    function patch(box){box.inner.rows.clear=noop}
    function optional(box){if(flag)box.inner.rows.clear=noop}
    function delayed(box){return ()=>box.inner.rows.clear=noop}
    const factory = box=>()=>box.inner.rows.clear=noop
    class Ledger {
      #box={inner:{rows:new Map()}}
      before(){this.#box.inner.rows.clear(); patch(this.#box); this.#box.inner.rows.clear(); this.#box.inner.rows.get(1)}
      after(){replace(this.#box); this.#box.inner.rows.get(2)}
      choose(){if(flag)patch(this.#box);this.#box.inner.rows.clear()}
      maybe(){optional(this.#box);this.#box.inner.rows.clear()}
      schedule(){delayed(this.#box);this.#box.inner.rows.clear()}
      retain(){factory(this.#box);this.#box.inner.rows.clear()}
    }
  `,({current:f})=>{
    const effects = fn=>f.uncertainties.filter(u=>u.enclosing===id(fn+'@1') && u.reason.expression.includes('.rows.'))
      .map(u=>u.evidence.flow?.effects?.map(e=>e.method) ?? [])
    assert.deepEqual(effects('before'),[['clear'],[],['get']])
    assert.deepEqual(effects('after'),[[]])
    for (const fn of ['choose','maybe','schedule','retain']) assert.deepEqual(effects(fn),[['clear']])
  }))
