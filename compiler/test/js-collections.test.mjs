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
  })
})
