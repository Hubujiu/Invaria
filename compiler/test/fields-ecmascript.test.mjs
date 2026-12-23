import test from 'node:test'
import assert from 'node:assert/strict'
import { parse } from '../plugins/builtin/languages/ecmascript/index.mjs'
import { bus } from '../commands/index.mjs'
import { fixture } from './helpers.mjs'

const file = 'src/counter.ts'
function analyze(source,name=file) {
  const ir = parse({files:{[name]:source},paths:[name],options:{},virtualStubs:{}}).byFile[name]
  assert.deepEqual(ir.parseErrors,[])
  const slots = ir.symbols.filter(s=>s.slot)
  const uses = (ir.syntax.flow ?? []).filter(r=>r.kind==='receiver' && r.value.declared)
  return {ir,slots,uses,operations:uses.filter(r=>r.operation)}
}

test('property syntax alone cannot establish an instance declaration',()=>{
  const {slots,uses} = analyze(`
    class Guard {
      static flag = false
      get name(){ return "n" }
      set name(value) {}
      accessor supplied = 0
      declare absent: unknown
      @replace decorated = 1
      constructor(key) {
        this[key] = 3
        if (key) this.optional = 4
        this.name = key
        this.supplied = 5
        this.flag = true
        this.total += 1
      }
      run(){this.optional++; this.decorated--; this.absent = 1; this.flag = false}
    }
    @replace class Wrapped { state = 0; change(){this.state++} }
    class Derived extends Base { constructor(){super(); this.rebound = 0} }
    const object = {count:2,change(){ this.count++ }}
    function update(){this.outside = 3}`)
  assert.deepEqual(slots,[])
  assert.deepEqual(uses,[])
})

test('ambiguous declarations do not win by order or by matching a method name',()=>{
  const {slots,uses} = analyze(`
    class Pair { x=1; x=2; write(){this.x=3} }
    class Shadow { state=1; get state(){return 2} update(){this.state++} }
    class Conflict { y=1; ['y'](){}; visit(){this.y=3} }
    class Dynamic { k=1; [getName()](){}; active(){this.k=2} }
    class Merged { left=1; change(){this.left++} }
    class Merged { right=2; change(){this.right++} }`)
  assert.deepEqual(slots,[])
  assert.deepEqual(uses,[])
})

test('a different receiver, mutable key, static method or nested function cannot borrow this',()=>{
  const {slots,uses} = analyze(`
    class Cell {
      value = 0
      static run(){this.value++}
      @replace modified(){ this.value=2 }
      run(other,key){
        other.value = 1
        this[key] = 2
        function nested(){this.value += 3}
        const factory = { change(){this.value++} }
        class Local { change(){this.value++} }
      }
    }`)
  assert.deepEqual(uses,[])
  assert.deepEqual(slots.map(s=>s.name),['Cell.value'])
})

test('forwarding an instance field through a parameter or return keeps the later write open',()=>
  fixture({[file]:`
    function touch(arg){arg[0]=2}
    function pass(input){return input}
    class Bag {
      #items=[]
      first(){const a=this.#items; const b=a; touch(b)}
      second(){const c=pass(this.#items); c.size++}
    }`},async root=>{
    await bus.dispatch('sync',{},{root})
    const {facts} = await bus.dispatch('facts',{},{root})
    assert.deepEqual(facts.accesses.map(a=>a.kind),['read','read'])
    for (const [expr,kinds] of [['arg[0]=2',['argument']],['c.size++',['result','argument']]]) {
      const u = facts.uncertainties.find(u=>u.reason.expression===expr)
      assert.equal(u.subject.effectBound,'may-write')
      assert.equal(u.evidence.flow.declared,true)
      assert.deepEqual(u.evidence.flow.targets,[file+'#Bag.private:items'])
      assert.deepEqual(u.evidence.flow.steps.map(s=>s.kind),kinds)
    }
  }))

test('invoking any method on a field or an immutable alias is never a proven read or write',()=>{
  const {uses,operations} = analyze(`
    class View {
      #table = new Map()
      run(method) {
        this.#table.set("x",1)
        this.#table.has("k")
        this.#table[method]()
        const first = this.#table
        const handle = first
        handle.clear()
      }
    }`)
  assert.deepEqual(operations,[])
  assert.deepEqual(uses.map(r=>r.line),[5,6,7,10])
  assert(uses.every(r=>r.value.symbol===file+'#View.private:table'))
})

test('only a private slot itself can have direct lexical access, including an immutable this alias and arrow',()=>{
  const {ir,slots,operations} = analyze(`
    class Counter {
      #value: number
      private typed = 0
      constructor(start=1){
        this.#value = start
        this.allowed = []
        this.allowed = [start]
      }
      run(n) {
        const self=this
        self.#value += n
        this.typed = this.#value
        const inner = () => --this.#value
        const current=this.#value
        return current
      }
    }`)
  assert.deepEqual(slots.map(s=>s.slot),[
    {owner:'Counter',member:'private:value',kind:'value'},
    {owner:'Counter',member:'typed',kind:'value'},
    {owner:'Counter',member:'allowed',kind:'collection'}])
  for (const s of slots) {
    assert.equal(s.id,file+'#'+s.name)
    assert.equal(s.kind,'state')
    assert.match(ir.syntax.scopes[s.id],/^[a-f0-9]{64}$/)
  }
  assert.deepEqual(operations.map(({line,operation:o})=>[line,o.kind,o.method,o.certainty]),[
    [8,'write','=','open'],[12,'write','+=','direct'],[13,'write','=','open'],[13,'read','.','direct'],
    [14,'write','--','direct'],[15,'read','.','direct']])
  assert.equal(operations.find(s=>s.line===14).from,file+'#inner@1')
  assert(operations.filter(r=>r.operation.certainty==='direct').every(r=>r.value.symbol===file+'#Counter.private:value'))
})

test('nested mutation, retrieval, delete and aliasing stay open and distinct from a private reassignment',()=>{
  const {operations} = analyze(`
    class Bag {
      #values = []
      run(key,item) {
        const current=this.#values
        current[key] = item
        this.#values[0]++
        delete this.#values[key]
        this.#values[key].label = item
        this.#values = []
        return this.#values[0]
      }
    }`, 'src/bag.js')
  assert.deepEqual(operations.map(({operation:o})=>[o.expression,o.kind,o.certainty]),[
    ['current[key] = item','write','open'],['this.#values[0]++','write','open'],
    ['delete this.#values[key]','write','open'],['this.#values[key].label = item','write','open'],
    ['this.#values = []','write','direct'],['this.#values[0]','read','open']])
})

test('constructor suppression does not hide a replacement after an earlier write',()=>{
  const {operations} = analyze(`
    class Counter {
      #value: number
      constructor(seed){
        this.#value ??= seed
        this.#value = 0
      }
    }`)
  assert.deepEqual(operations.map(s=>s.operation.method),['??=','='])
})

test('assignment targets inside patterns and loop headers are writes, with separate source positions',()=>{
  const {operations} = analyze(`
    class Buffer {
      #cursor = 0
      use(input){
        [this.#cursor,this.#cursor] = input
        for (this.#cursor of input) {}
        for (this.#cursor in input) {}
      }
    }`)
  assert.deepEqual(operations.map(s=>s.operation.method),['=','=','of','in'])
  assert(operations.every(s=>s.operation.kind==='write' && s.operation.certainty==='direct'))
  assert.notEqual(operations[0].column,operations[1].column)
})

test('private method names cannot be obtained by a computed string and instance methods do not borrow static ones',()=>{
  const {ir} = analyze(`
    class Sample {
      #go(){}
      static next(){}
      next(){}
      call(){
        this.#go()
        this['#go']()
        this.next()
      }
      static dispatch(){this.next()}
    }
    class Duplicate {
      next(){}
      next(){}
      call(){this.next()}
    }`)
  const calls = ir.syntax.flow.filter(r=>r.kind==='invoke')
  assert.deepEqual(calls.map(c=>[c.line,c.value.symbol]),[
    [7,file+'#private:go@1'],[9,file+'#next@2'],[11,file+'#next@1']])
})

test('lexical owner and explicit binding determine category, never the variable or method spelling',()=>{
  const main = `
    namespace One { export class Index { items = new Map(); handle: Descriptor } }
    namespace Two { export class Index { items:number[]; path="file"; constructor(private active:boolean){} } }
    const Local = class { data = new Set() }`
  const source = "import type {FileHandle as Descriptor} from 'node:fs/promises'"+main
  const {slots,ir} = analyze(source)
  assert.deepEqual(slots.map(s=>[s.name,s.slot.kind]),[
    ['One.Index.items','collection'],['One.Index.handle','file'],['Two.Index.items','collection'],
    ['Two.Index.path','value'],['Two.Index.active','value'],['Local.data','collection']])
  const changed = analyze(source.replace('node:fs/promises','./mock')+'\nclass Map {}')
  for (const s of slots.slice(0,2)) {
    assert.equal(changed.slots.find(x=>x.id===s.id).slot.kind,'value')
    assert.notEqual(changed.ir.syntax.scopes[s.id],ir.syntax.scopes[s.id])
  }
  const local = file+'#Local.data'
  assert.equal(changed.ir.syntax.scopes[local],ir.syntax.scopes[local])
})

test('private methods with the same spelling retain independent field targets after incremental edits',()=>{
  const name = 'src/pairs.mjs'
  const source = `class A {
    #count=0
    #reset(v){this.#count=v}
    act(v){this.#reset(v)}
  }
  class B {
    #count=0
    #reset(v){const self=this; self.#count+=v}
    act(v){this.#reset(v)}
  }`
  return fixture({[name]:source},async (root,put)=>{
    const run = (op,args={})=>bus.dispatch(op,args,{root})
    const check = async target=>{
      const {facts} = await run('facts')
      assert(facts.symbols.every(s=>s.id.split('#').length===2))
      for (const [i,owner] of ['A',target].entries()) {
        const method = name+'#private:reset@'+(i+1), entry = name+'#act@'+(i+1)
        const binding = name+'#'+owner+'.private:count'
        const [write] = facts.accesses.filter(a=>a.from===method)
        assert.equal(write.binding,binding)
        assert.equal(write.provenance,'static')
        assert.equal(write.kind,'write')
        assert.deepEqual(facts.uncertainties.find(u=>u.enclosing===entry).evidence.flow.targets,[method])
        assert.equal((await run('effects',{start:entry})).truth,'unknown')
        const possible = await run('effects',{start:entry,view:'possible'})
        assert.deepEqual(possible.items.map(r=>[r.kind,r.binding]).sort(),
          i===0 ? [['write',binding]] : [['read',binding],['write',binding]])
        assert.equal((await run('effects',{start:method})).staticTruth,'true')
      }
    }
    await run('sync')
    await check('B')
    put({[name]:source.replace('class B','class C')})
    const edit = await run('sync')
    await check('C')
    assert.equal(edit.factsSha,(await run('sync',{full:true})).factsSha)
    await check('C')
  })
})

test('the linked graph reports a receiver once per operation without inferring a write from call spelling',()=>
  fixture({[file]:`class Tape {
    #values = []
    change(k,v){const a=this.#values; a.push(v); a[k]=v; this.#values.clear()}
    item(){return this.#values[0]}
  }`},async root=>{
    const run = (op,args={})=>bus.dispatch(op,args,{root})
    await run('sync')
    const {facts} = await run('facts')
    const binding = file+'#Tape.private:values'
    assert.deepEqual(facts.accesses,[])
    assert.deepEqual(facts.uncertainties.map(u=>[u.reason.expression,u.subject.effectBound]),[
      ['a.push(v)','may-call'],['a[k]=v','may-write'],['this.#values.clear()','may-call'],['this.#values[0]','may-read']])
    for (const u of facts.uncertainties) {
      assert.deepEqual(u.evidence.flow.targets,[binding])
      assert.equal(u.evidence.flow.role,'receiver')
      assert.equal(u.evidence.candidateSetClosed,false)
    }
    for (const [method,kind] of [['change','write'],['item','read']]) {
      const start = file+'#'+method+'@1'
      const trial = await run('effects',{start,binding,view:'possible'})
      assert.equal(trial.truth,'unknown')
      assert.equal(trial.counts.confirmed,0)
      assert.deepEqual(trial.items.map(i=>i.kind),[kind])
    }
  }))

test('an explicit review of a public slot expires when the unchanged initializer receives a new default',()=>{
  const source = 'class Counter { value:number; constructor(seed=1){this.value=seed} tune(n){this.value=n} }'
  const from = file+'#tune@1', target = file+'#Counter.value'
  const rule = {id:'declared',from,expression:'this.value=n',kind:'write',target,complete:true,
    evidence:[from],rationale:'The test controls the class receiver.'}
  return fixture({[file]:source,'invaria.bindings.json':{version:1,bindings:[rule]}},async(root,put)=>{
    const run = (op,args={})=>bus.dispatch(op,args,{root})
    await run('sync')
    const {facts} = await run('facts')
    const [issue] = facts.uncertainties
    assert.equal(issue.subject.effectBound,'may-write')
    assert.deepEqual(issue.evidence.flow.targets,[target])
    assert.equal(issue.evidence.flow.declared,true)
    assert.deepEqual(facts.accesses,[])
    assert.equal((await run('effects',{start:from})).truth,'unknown')
    const {generationId,reviewDigest} = await run('bindings preview')
    await run('bindings import',{generationId,reviewDigest})
    const confirmed = await run('effects',{start:from})
    assert.equal(confirmed.truth,'true')
    assert.equal(confirmed.staticTruth,'unknown')
    put({[file]:'\n'+source})
    assert.deepEqual((await run('sync')).stale,[])
    put({[file]:source.replace('seed=1','seed=2')})
    const edited = await run('sync')
    assert.deepEqual(edited.stale,[issue.id])
    assert.equal((await run('effects',{start:from})).truth,'unknown')
    assert.equal((await run('facts')).facts.accesses.length,0)
    assert.equal(edited.factsSha,(await run('sync',{full:true})).factsSha)
  })
})
