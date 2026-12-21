import test from 'node:test'
import path from 'node:path'
import assert from 'node:assert/strict'
import { root } from './fixture.mjs'
import { snapshot } from '../snapshot.mjs'
import { compile } from '../model.mjs'
import { review } from '../pr.mjs'
import { extract } from '../facts.mjs'
import { routeData } from '../route.mjs'
import { variations } from './variations.mjs'

const base=snapshot(path.join(root,'examples/polyglot/cgo'))
const file='src/orders/checkout.go',original=base.sources[file],versions=variations('cgo',original)
const scenario=text=>({...base,sources:{...base.sources,[file]:text}})
const probe=text=>extract(scenario(text).sources)
const calls=g=>g.calls.filter(r=>r.file===file)
test('the real cgo import, Clang declaration and C ABI agree on one typed path',()=>{
  const m=compile(base)
  assert.deepEqual(m.diagnostics,[])
  const evidence=routeData(m,'stock','Reserve',false)
  assert.equal(evidence.pathKnown,true)
  assert.equal(evidence.sites[0].resolution,'cgo')
  assert.equal(evidence.sites[0].via.signature,'i32(i32,i32)')
  assert.equal(evidence.sites.at(-1).file,'src/inventory/hold.c')
  assert.deepEqual(calls(m.facts).map(c=>[c.to,c.line,c.column]),[['src/inventory/mod.rs#Reserve',10,9]])
  assert.deepEqual(compile(scenario(versions.privateCall)).diagnostics.map(d=>d.rule),['PRIVATE_ENTRY'])
  const direct=review(base,scenario(versions.direct))
  assert.deepEqual(direct.diagnostics.map(d=>[d.rule,d.line,d.column]),[['OWNER_WRITE',11,2]])
  assert.deepEqual(direct,review(base,scenario(versions.direct),{incremental:false}))
  const leak=compile(scenario(versions.uncertain))
  assert.deepEqual(leak.diagnostics.map(d=>[d.rule,d.line,d.column]),[['UNCERTAIN',11,8]])
})

test('cross-language signature mismatches, missing symbols and indirect calls cannot mint a cgo edge',()=>{
  for(const [before,after] of [
    ['int Reserve','long Reserve'],['int qty);','int qty, ...);'],['int Reserve','static int Reserve'],
    ['int sku, int qty);','int sku);'],['return C.Reserve','fn := C.Reserve\n\treturn fn'],
    ['extern','// extern'],['extern','#include "unknown.h"\nextern'],['extern','#cgo CFLAGS: -Dother=1\nextern'],
    ['extern','int Hidden(void) {return 2;}\nextern'],['extern','extern int (*opaque)(int);\nextern'],
  ]){
    const graph=probe(original.replace(before,after))
    assert.equal(calls(graph).length,0,after)
    assert(graph.problems.some(p=>p.file===file),after)
  }
  const missing=probe(original.replaceAll('Reserve','NoSuchEntry'))
  assert.equal(calls(missing).length,0)
  assert(missing.problems.some(p=>/Unresolved C ABI/.test(p.message)))
  const wrong=probe(versions.direct.replace('Stock[2]','Stock[10]'))
  assert(wrong.problems.some(p=>/incompatible/.test(p.message)))
  assert(!wrong.accesses.some(a=>a.file===file))
})
test('cgo names are file-local, actual lower-case names work and package shadows cannot authorize access',()=>{
  const provider='src/inventory/api.c'
  const mini='package orders\n// extern int reserve(int qty);\nimport "C"\nfunc Edit() bool { return C.reserve(2)==1 }\n'
  const src={[file]:mini,[provider]:'int reserve(int qty){return qty;}'}
  const graph=extract(src)
  assert.deepEqual(graph.problems,[])
  assert.deepEqual(calls(graph).map(c=>c.to),[provider+'#reserve'])
  const second='src/orders/other.go'
  const unbound=extract({...src,[second]:mini.replace('Edit','Other').replace('int reserve','int different')})
  assert(!unbound.calls.some(c=>c.file===second))
  assert(unbound.problems.some(p=>p.file===second))
  const shadow=extract({...src,[file]:mini.replace('return C.reserve(2)','C:=struct{ Reserve int }{}\nreturn C.reserve')})
  assert(shadow.problems.some(p=>p.message.includes('Shadowed cgo namespace')))
  assert.equal(calls(shadow).length,0)
  const fake=extract({[file]:'package orders\n// import "C"\nconst X="C"\n'})
  assert(!fake.engine.includes('libclang'))
  assert.deepEqual(fake.problems,[])
})
