import test from 'node:test'
import assert from 'node:assert/strict'
import {parse} from '../plugins/builtin/languages/ecmascript/index.mjs'

test('JS global assignment symbols cannot alter the checker results of a cached JS or TS file',()=>{
  const files={
    'src/change.js':`export function spare(){}
      Array.from=spare; Set.other=spare; Function.helper=spare
      Object.create=spare; globalThis.Reflect=spare; Map.extra=spare`,
    'src/api.js':`import {read} from 'contract'
      export function invoke(){return Array.from([])}
      export function query(){return read()}
      export function test(){Reflect.get(Object.create(null),'key')}
      export const values=new Map(), seen=new Set()`,
    'src/typed.ts':`import {read} from 'contract'
      export function query(){return read()}
      export function invoke(){return Array.from([])}`
  }
  const batch=inputs=>parse({files:inputs,paths:Object.keys(files),options:{},
    virtualStubs:{contract:'export declare function read(): string'}}).byFile
  const combined=batch(files)
  for (const [file,source] of Object.entries(files)) {
    const single=batch({[file]:source})[file]
    assert.deepEqual(single.parseErrors,[])
    assert.deepEqual(combined[file],single,file)
    if (file==='src/change.js') continue
    assert.equal(single.symbols.find(s=>s.name==='query').signature,'(): string')
    assert(!single.anchors.find(a=>a.expression==='Array.from([])').local)
  }
})

test('the local checker distinguishes assignment-only symbols from lexical and imported names',()=>{
  const file='src/write.js'
  const source=`import {Reflect} from './other'
    Array.from=unknown
    class Object {}
    Object.other=unknown
    export function use(Set){
      let Map={}
      Array.from([]); Object.fromEntries([]); Set.from([]); Map.from([]); Reflect.from([])
    }`
  const ir=parse({files:{[file]:source},paths:[file,'src/other.js'],options:{},virtualStubs:{}}).byFile[file]
  const call=root=>ir.anchors.find(a=>a.kind==='call-anchor' && a.root===root)
  assert.deepEqual(ir.parseErrors,[])
  assert(!call('Array').local)
  assert.equal(call('Object').local,true)
  assert.equal(call('Map').local,true)
  assert.equal(call('Set').parameter,true)
  assert.equal(call('Reflect').targetFile,'src/other.js')
})
