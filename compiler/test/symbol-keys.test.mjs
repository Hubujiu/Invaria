import assert from 'node:assert/strict'
import test from 'node:test'
import {parse} from '../plugins/builtin/languages/ecmascript/index.mjs'
import {fixture} from './helpers.mjs'
import {bus} from '../commands/index.mjs'

function declaration(key,setup='') {
  return setup+'\nconst out=new Set();export class Table{ ['+key+'](){} write(){out.clear()} run(){this.write()} }'
}

for (const ext of ['js','ts']) {
  const file='src/subject.'+ext
  const symbol=file+'#write@1'
  function read(key,setup) {
    const ir=parse({files:{[file]:declaration(key,setup)},paths:[file],options:{},virtualStubs:{}}).byFile[file]
    assert.deepEqual(ir.parseErrors,[])
    assert(!ir.calls.some(e=>e.to===symbol))
    return ir.syntax.flow?.find(s=>s.kind==='invoke' && s.value.symbol===symbol)
  }
  test(ext+' disjoint symbol keys leave the named method as an open declaration',()=>{
    for (const key of ["Symbol.for('write')","Symbol('write')",'Symbol.iterator','Symbol.toStringTag',
      "Symbol['asyncIterator']"]) assert(read(key)?.value.declared,key)
    assert(read('method',"const method=Symbol.for('write')")?.value.declared)
    for (const key of ['custom()','method','Symbol.unrecognized','Symbol.prototype','Symbol.keyFor(token)',
      "Symbol['for']","'write'",'Symbol.iterator()']) assert(!read(key),key)
    for (const change of [
      'Symbol.for=other','globalThis.Symbol.for=other','globalThis.Symbol=other','const Symbol=shim',
      'Symbol[method]=other','const alias=Symbol; alias.for=other','globalThis[method]=other',
      'Object.assign(globalThis,{Symbol:other})','Object.defineProperty(globalThis,method,{value:other})',
      "Object.defineProperty(Symbol,'for',{value: other})",'function patch(s){s.for=other} patch(Symbol)'
    ]) assert(!read("Symbol.for('write')",change),change)
  })

  test(ext+' changing the key provider withdraws a method review and does not restore it implicitly',()=>
    fixture({[file]:declaration("Symbol.for('write')")},async(root,put)=>{
      const ask=(op,args={})=>bus.dispatch(op,args,{root})
      const read=async setup=>{
        if (setup!==undefined) put({[file]:declaration("Symbol.for('write')",setup)})
        const edit=await ask('sync')
        const {facts}=await ask('facts')
        assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
        return {edit,u:facts.uncertainties.find(u=>u.reason.expression==='this.write()')}
      }
      const {u}=await read()
      assert.deepEqual(u.evidence.flow.targets,[symbol])
      assert(!u.evidence.candidateSetClosed)
      await ask('uncertainty resolve',{id:u.id,to:symbol,rationale:'Review this method of the original class.'})
      const writes=async()=>(await ask('effects',{start:u.enclosing,view:'confirmed',kind:'write'})).total
      assert.equal(await writes(),1)
      assert.deepEqual((await read('// whitespace')).edit.stale,[])
      const changed=await read('Symbol.for = () => "write";')
      assert(changed.edit.stale.includes(u.id))
      assert(!changed.u.evidence.flow)
      await read('')
      assert.equal(await writes(),0)
    }))
}
