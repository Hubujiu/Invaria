import assert from 'node:assert/strict'
import test from 'node:test'
import {fixture} from './helpers.mjs'
import {bus} from '../commands/index.mjs'
import {parse} from '../plugins/builtin/languages/ecmascript/index.mjs'

const file='src/queue.js', id=name=>file+'#'+name
const code=`export class Queue extends Map {
 #active=new Map()
 #older=new Map()
 get count(){ return this.#active.size }
 total(){return this.count}
 flush(){ this.#older=this.#active; this.#active=new Map() }
 write(a,b){this.#active.set(a,b)}
 read(a){return this.#older.get(a)}
}`
const front=id('Queue.private:active'), back=id('Queue.private:older')

const inspect = source=>{
  const ir=parse({files:{[file]:source},paths:[file],options:{},virtualStubs:{}}).byFile[file]
  assert.deepEqual(ir.parseErrors,[])
  return ir.symbols.filter(s=>s.slot && s.protocol)
}
test('rotating branded containers keeps native candidates separate from direct slot updates',()=>
  fixture({[file]:code},async root=>{
    const ask=(name,args={})=>bus.dispatch(name,args,{root})
    await ask('sync')
    const {facts}=await ask('facts')
    assert.deepEqual(facts.accesses.map(a=>[a.binding,a.kind]),[[back,'write'],[front,'read'],[front,'write']])
    for (const [name,target,kind] of [['read',back,'read'],['write',front,'write'],['total',front,'read']]) {
      const result=await ask('effects',{start:name,view:'possible'})
      assert.deepEqual(result.items.map(i=>[i.binding,i.kind]),[[target,kind]])
      assert.equal(result.truth,'unknown')
      assert.equal((await ask('effects',{start:name,view:'confirmed'})).total,0)
    }
  }))

test('mixed, patched, imported and dynamically supplied containers do not establish a stable protocol',()=>{
  const add=method=>code.slice(0,-1)+method+'}'
  for (const source of [
    code.replace('this.#active=new Map()', 'this.#active=new Set()'),
    code.replace('flush()', 'flush(Map)'),
    code.replace('this.#active=new Map()', 'this.#active=external()'),
    add('reset(){this.#active ||= new Map()}'),
    add('reset(x){[this.#active] = x}'),
    add('static update(other,val) { other.#active = val }'),
    add('static update(other,val) { other.#active.get = val }'),
    add('static update(other,val) { const copy=other.#older; copy.set = val }'),
    add('update() { const m = this.#older; m.get=other }'),
    add('update() { Object.defineProperty(this.#active,"set",patch) }'),
    add('update() { patch(this.#active) }')+';function patch(m){m.set=other}',
    code.replaceAll('#',''),
    'import {Map} from "external"; '+code,
    code+';Map=external'
  ]) assert.deepEqual(inspect(source),[],source)
  for (const [name,init] of [['Set','new Set()'],['WeakSet','new WeakSet()'],['WeakMap','new WeakMap()'],['Array','[]']])
    assert.deepEqual(inspect(code.replaceAll('new Map()',init)).map(s=>s.protocol),[name,name])
  assert(inspect(code+';Map.prototype.get=patched').every(s=>!s.operations.some(op=>op.method==='get')))
})

test('approvals of the receiving slot expire when a supplier or a replacement changes',async()=>{
  const config={version:1,bindings:[{id:'inspect',from:id('read@1'),target:back,expression:'this.#older.get(a)',
    kind:'read',complete:false,evidence:[id('read@1')],rationale:'This consumer reads the previous container.'}]}
  for (const change of [
    code.replace('#active=new Map()', '#active=new Map(seed)'),
    code.replace('this.#active=new Map()', 'this.#active=new Map(refill)'),
    code.replace('this.#active=new Map()', 'this.#active=unknown'),
    code.replace('total(){','static patch(other){other.#active.get=noop} total(){'),
    code.replace('this.#older=this.#active', 'this.#older=new Map()')
  ]) await fixture({[file]:code,'invaria.bindings.json':config},async(root,put)=>{
    const ask=(name,args={})=>bus.dispatch(name,args,{root})
    await ask('sync')
    const {generationId,reviewDigest}=await ask('bindings preview')
    const {change:{imported}}=await ask('bindings import',{generationId,reviewDigest})
    assert.equal(imported.length,1)
    put({[file]:change})
    const edit=await ask('sync')
    assert.deepEqual(edit.stale,imported,change)
    assert.equal((await ask('effects',{start:'read',view:'confirmed'})).total,0)
    assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
  })
})

test('an imported method patch invalidates all aliases but never merges the resources',()=>{
  const helper='src/tools.js'
  const source="import {patch} from './tools.js'; "+code.replace('flush(){','flush(){patch(this.#active);')
  const config={version:1,bindings:[{id:'inspect',from:id('read@1'),target:back,expression:'this.#older.get(a)',
    kind:'read',complete:false,evidence:[id('read@1')],rationale:'Use the native collection operation in this fixture.'}]}
  return fixture({[file]:source,[helper]:'export function patch(m){}','invaria.bindings.json':config},async(root,put)=>{
    const ask=(name,args={})=>bus.dispatch(name,args,{root})
    await ask('sync')
    const {generationId,reviewDigest}=await ask('bindings preview')
    const {change:{imported}}=await ask('bindings import',{generationId,reviewDigest})
    assert.equal(imported.length,1)
    put({[helper]:'export function patch(m){ m.get = ()=>0 }'})
    const edit=await ask('sync')
    assert.deepEqual(edit.stale,imported)
    const {facts}=await ask('facts')
    for (const [name,peer] of [[front,back],[back,front]]) {
      const s=facts.symbols.find(i=>i.id===name)
      assert.deepEqual(s.possibleAliases,[peer])
      assert(!s.operations.some(op=>op.method==='get'))
      assert(s.operations.some(op=>op.method==='set'))
    }
    const paths=await ask('effects',{start:'read',view:'possible'})
    assert(paths.items.every(r=>r.binding===back && r.path.every(e=>!e.bindingId)))
    assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
  })
})
