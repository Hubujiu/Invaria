import test from 'node:test'
import assert from 'node:assert/strict'
import { parse } from '../plugins/builtin/languages/ecmascript/index.mjs'
import { bus } from '../commands/index.mjs'
import { fixture } from './helpers.mjs'

const file = 'src/source.ts'
const id = name=>file+'#'+name
function analyze(source) {
  const ir = parse({files:{[file]:source},paths:[file],options:{},virtualStubs:{}}).byFile[file]
  assert.deepEqual(ir.parseErrors,[])
  return ir
}
const scenario = (source,check)=>fixture(typeof source==='string' ? {[file]:source} : source,async(root,put)=>{
  const run = (op,args={})=>bus.dispatch(op,args,{root})
  await run('sync')
  const {facts} = await run('facts')
  assert.deepEqual(facts.parseErrors,[])
  return check(facts,run,put)
})
const issue = (facts,expr)=>{
  const rows = facts.uncertainties.filter(u=>u.reason.expression===expr)
  assert.equal(rows.length,1,expr)
  return rows[0]
}

test('a syntax error stops before binding malformed assignment targets',()=>{
  const source = 'function run(a){ ({x: [a, ...]} = source) }'
  const ir = parse({files:{[file]:source},paths:[file],options:{},virtualStubs:{}}).byFile[file]
  assert(ir.parseErrors.length)
  assert.deepEqual(ir.symbols,[])
  assert.equal(ir.syntax,undefined)
})

test('patterns, loop headers, updates and type assertions invalidate a lexical target everywhere',()=>{
  for (const change of ['[a]=[c]','({a}=obj)','({key:[a=c]}=obj)','[...a]=items','({x,...a}=obj)',
    'for(a of items){}','for(a in obj){}','for({x:a} of items){}','a++','--a','(a as any)=c','a ||= c']) {
    const ir = analyze(`
      export function a(){} function b(){} function c(){}
      const alias=a
      function run(k){ ${change}; a(); alias(); (k?a:b)() }`)
    assert.deepEqual(ir.calls,[],change)
    assert.equal(ir.exports[id('a')],undefined,change)
    assert.deepEqual(ir.anchors.filter(a=>a.boundary).map(a=>a.expression),['a()','alias()'],change)
    const choice = issue(ir,'(k?a:b)()')
    assert.equal(choice.evidence.candidateSetClosed,false,change)
    assert.deepEqual(choice.subject.possibleTargets,[id('b')],change)
  }
})

test('keys, defaults, property writes and shadow bindings leave the outer declaration intact',()=>{
  const ir = analyze(`
    function a(){} function b(){}
    function shadow(a){ [a]=[b]; a() }
    function run(k,obj){ let x; ({[a]:x=a}=obj); obj[a]=x; a.x++; a(); (k?a:b)() }`)
  assert.deepEqual(ir.calls.map(c=>[c.from,c.to]),[[id('run'),id('a')]])
  assert.equal(issue(ir,'(k?a:b)()').evidence.candidateSetClosed,true)
})

test('var initializers and destructuring invalidate aliases and callback parameter evidence',()=>{
  const ir = analyze(`
    function x(){} var x=other
    function use(cb){ var cb=another; cb() }
    function call(f){ const alias=f; ({f}=obj); alias() }
    x()`)
  assert.deepEqual(ir.calls,[])
  assert.deepEqual((ir.syntax.flow ?? []).filter(r=>r.kind==='invoke'),[])
})

test('the erased this parameter occupies neither a runtime argument nor a default slot',()=>scenario(`
  function first(){} function second(){} function fallback(){}
  function run(this:void,cb:()=>void,next?:()=>void){cb();next?.()}
  function defaults(this:void,before=first,after=fallback){before();after()}
  run(first,second)
  defaults()`,facts=>{
  for (const [expression,fn,index] of [['cb()','first',0],['next?.()','second',1],
    ['before()','first',0],['after()','fallback',1]]) {
    const u = issue(facts,expression)
    assert.equal(u.evidence.candidateSetClosed,false)
    assert.deepEqual(u.evidence.flow.targets,[id(fn)])
    assert.deepEqual(u.evidence.flow.steps.map(s=>s.index),[index])
  }
  assert.deepEqual(facts.calls.map(c=>c.to),[id('run'),id('defaults')])
}))

test('entry dispatch is an open invocation, separate from both the lookup and same-key property dispatch',()=>
  scenario(`
    function entry(){} function property(){} function other(){}
    const table=new Map([['x',entry]])
    table.x=property
    table['set']('y',other)
    function run(){ table.get('x')(); table['x'](); table['get']('y')?.() }`,facts=>{
    assert.deepEqual(facts.calls,[])
    assert.deepEqual(facts.accesses.map(a=>[a.method,a.kind]),[['set','write'],['get','read'],['get','read']])
    for (const [expr,target,channel] of [["table.get('x')()",'entry','entry'],
      ["table['x']()",'property','property'],["table['get']('y')?.()",'other','entry']]) {
      const u = issue(facts,expr)
      assert.deepEqual(u.subject,{kind:'call',effectBound:'may-call'})
      assert.equal(u.evidence.candidateSetClosed,false)
      assert.equal(u.evidence.flow.role,'invoke')
      assert.deepEqual(u.evidence.flow.targets,[id(target)])
      assert.deepEqual(u.evidence.flow.steps.map(s=>s.channel),[channel])
    }
  }))

test('only a supported method on its intact receiver can establish a collection operation',()=>{
  const ir = analyze(`
    const table=new Map(), weak=new WeakMap(), set=new Set(), sparse=new WeakSet()
    const alias=table, detached=table.set
    alias.get(0); weak.has(key); set.add(key); sparse.delete(key)
    detached(key,0); table.add(key); set.set(key,1); sparse.clear(); weak.clear()
    new table.set(key,1)
    const other=new Map(); const copy=other
    copy['set']=fn; other.set(key,1); other.get(key)
    const dynamic=new Map(); dynamic[key]=fn; dynamic.get(key)
    const local={set(k,v){},get(k){}}
    local.set(key,fn); local.get(key)()`)
  assert.deepEqual(ir.accesses.map(a=>[a.binding,a.method]),[
    [id('table'),'get'],[id('weak'),'has'],[id('set'),'add'],[id('sparse'),'delete'],[id('other'),'get']])
  for (const expr of ['detached(key,0)','table.add(key)','set.set(key,1)','sparse.clear()',
    'weak.clear()','new table.set(key,1)','other.set(key,1)','dynamic.get(key)'])
    assert.equal(issue(ir,expr).subject.effectBound,'may-call')
  assert(!ir.syntax.flow.some(row=>row.channel==='entry'))
})

test('object keys and array indices use string coercion while Map preserves numeric identity',()=>scenario(`
  function numeric(){} function text(){}
  const array=[numeric], object={'0':text}
  const table=new Map([[0,numeric] as const,['0',text]] as const)
  function read(){
    array['0']()
    object[0]()
    table.get(0)()
    table.get('0')()
  }`,facts=>{
  for (const [expr,target] of [["array['0']()",'numeric'],['object[0]()','text'],
    ['table.get(0)()','numeric'],["table.get('0')()",'text']]) {
    assert.deepEqual(issue(facts,expr).evidence.flow.targets,[id(target)])
  }
}))

test('a class or import named like a built-in collection cannot provide its protocol',()=>{
  for (const declaration of ["import {Map} from 'custom'",'class Map {set(){} }','Map=Other']) {
    const ir = analyze(declaration+'; const table=new Map(); table.set(1,2)')
    assert(!ir.symbols.some(s=>s.protocol || s.kind==='state'))
    assert.deepEqual(ir.accesses,[])
    assert(!ir.consumers.some(c=>c.requiresOperation))
  }
})

test('instance, prototype and descriptor replacements invalidate only the affected methods',()=>{
  for (const replacement of ['Map.prototype.set=other','delete a.set',"Object.defineProperty(a,'set',desc)",
    'Object.assign(a,{set:other})',"Reflect.set(a,'set',other)",'Object.defineProperties(a,{set:desc})']) {
    const ir = analyze('const table=new Map(), a=table; '+replacement+'; table.set(1,2); table.get(1)')
    assert.deepEqual(ir.accesses.map(a=>a.method),['get'],replacement)
    assert.equal(issue(ir,'table.set(1,2)').subject.effectBound,'may-call',replacement)
  }
})

test('replacing one CommonJS export through a namespace alias invalidates only that member',()=>scenario({
  'src/lib.js':'exports.fn=function initial(){}; exports.safe=function safe(){}',
  'src/main.js':`const lib=require('./lib')
    const copy=lib
    copy.fn=other
    function run(){lib.fn(); lib.safe()}`
},facts=>{
  assert.deepEqual(facts.calls.map(c=>c.to),['src/lib.js#safe@1'])
  assert.equal(issue(facts,'lib.fn()').subject.effectBound,'may-call')
  assert.equal(issue(facts,'lib.fn()').evidence.flow,undefined)
}))

test('same-named methods of an imported object cannot create map-entry evidence',()=>scenario({
  'src/object.ts':'export const table={set(){},get(){}}',
  [file]:`import {table} from './object'
    function f(){}
    function run(){table.set('x',f); table.get('x')()}`
},facts=>{
  assert.deepEqual(facts.accesses,[])
  for (const expr of ["table.set('x',f)","table.get('x')","table.get('x')()"]) {
    const u = issue(facts,expr)
    assert.equal(u.subject.effectBound,'may-call')
    assert(!u.evidence.flow?.targets.includes(id('f')))
  }
}))

test('an imported container is not the destination function of its method arguments',()=>{
  const files = {'src/lib.ts':'export const items=new Map(); export function helper(x){}',
    [file]:`import {items,helper} from './lib'
      function put(x){items.set(0,x); helper(x)}`}
  const ir = parse({files,paths:Object.keys(files),options:{},virtualStubs:{}}).byFile[file]
  assert.deepEqual(ir.syntax.flow.filter(row=>row.kind==='argument').map(r=>[r.to,r.imported]),
    [[undefined,undefined],['src/lib.ts#helper',true]])
  const store = ir.syntax.flow.find(r=>r.kind==='store')
  assert.deepEqual([store.to,store.imported,store.requiresMethod],['src/lib.ts#items',true,'set'])
})

test('property syntax emits one open operation per access and never guesses effects from a method name',()=>{
  const ir = analyze(`
    function run(input,k,pairs){
      const a=input, b=a
      b[0]=2; a.count++; b.nested[k] ??= 1; delete a[k]
      ;[b.x,b.y]=pairs
      for(a.key of pairs){}
      for(b[k] in pairs){}
      ;(a.prop as any)=4
      b.set(k,3); a.clear(); b.nested.pop()
      return [a.nested.item,b[k],a?.value]
    }
    function metadata(text:string,flag:boolean,v:number|undefined){
      const alias=text
      return [alias.length,text[0],flag.valueOf,v?.constructor]
    }`)
  const ops = ir.syntax.flow.filter(r=>r.operation)
  assert.deepEqual(ops.map(r=>[r.operation.expression,r.operation.method]),[
    ['b[0]=2','='],['a.count++','++'],['b.nested[k] ??= 1','??='],['delete a[k]','delete'],
    ['b.x','='],['b.y','='],['a.key','of'],['b[k]','in'],['(a.prop as any)=4','='],
    ['a.nested.item','.'],['b[k]','[]'],['a?.value','.']])
  assert(ops.every(r=>r.kind==='receiver' && r.operation.certainty==='open'))
  for (const [index,row] of ops.entries()) {
    assert.deepEqual(row.value,{owner:id('run'),index:0,stable:true})
    assert.equal(row.operation.kind,index<9?'write':'read')
  }
  assert.deepEqual(ir.accesses,[])
})

test('a property operation survives an absent caller and retains possible forwarded and direct receivers',()=>
  scenario(`
    const bucket=new Map()
    function missing(a){a[0]=2}
    function touch(first,a){const b=a; b.x=2; b.set(1,2); return b[1]}
    function forward(state){const alias=state; touch(0,alias)}
    function run(){forward(bucket)}
    function edit(k){const cache=bucket; cache[k]=1; return cache.size}`,async(facts,run)=>{
    assert.deepEqual(facts.accesses,[])
    const unresolved = issue(facts,'a[0]=2')
    assert.equal(unresolved.subject.effectBound,'may-write')
    assert.equal(unresolved.subject.parameter,true)
    assert.deepEqual(unresolved.evidence.flow.targets,[])
    assert.equal((await run('effects',{start:'missing'})).truth,'unknown')
    for (const [expr,bound,hops] of [['b.x=2','may-write',2],['b.set(1,2)','may-call',2],
      ['b[1]','may-read',2],['cache[k]=1','may-write',0],['cache.size','may-read',0]]) {
      const u = issue(facts,expr)
      assert.equal(u.subject.effectBound,bound)
      assert.equal(u.evidence.candidateSetClosed,false)
      assert.equal(u.evidence.flow.role,'receiver')
      assert.deepEqual(u.evidence.flow.targets,[id('bucket')])
      assert.equal(u.evidence.flow.steps.length,hops)
    }
    const possible = await run('effects',{start:'run',view:'possible'})
    assert.equal(possible.counts.confirmed,0)
    assert.deepEqual(possible.items.map(i=>i.kind).sort(),['read','write'])
  }))

test('a provider protocol follows export aliases and is rechecked on replacement and local overrides',()=>{
  const provider = 'src/provider.ts', state = provider+'#state'
  const original = 'const state=new Map(); export {state as shared}'
  return scenario({
    [provider]:original,
    'src/barrel.ts':"export {shared as registry} from './provider'",
    [file]:`import {registry as root} from './barrel'
      const alias=root
      function run(){alias.set('x',1); root.get('x'); alias.add(1); root[0]=2}`
  },async(facts,run,put)=>{
    function check(snapshot,expected,open) {
      assert.deepEqual(snapshot.accesses.map(a=>[a.method,a.binding]),expected.map(m=>[m,state]))
      for (const expr of open) {
        const u = issue(snapshot,expr)
        assert.equal(u.subject.effectBound,'may-call')
        assert.equal(u.evidence.candidateSetClosed,false)
      }
      const bracket = issue(snapshot,'root[0]=2')
      assert.equal(bracket.subject.effectBound,'may-write')
      assert.deepEqual(bracket.evidence.flow.targets,[state])
    }
    check(facts,['set','get'],['alias.add(1)'])
    for (const [source,expected,open] of [
      [original.replace('new Map','new Set'),['add'],["alias.set('x',1)","root.get('x')"]],
      [original+'; const local=state; local.set=other',['get'],["alias.set('x',1)",'alias.add(1)']],
      [original,['set','get'],['alias.add(1)']]
    ]) {
      put({[provider]:source})
      const refresh = await run('sync')
      check((await run('facts')).facts,expected,open)
      assert.equal(refresh.factsSha,(await run('sync',{full:true})).factsSha)
    }
  })
})
