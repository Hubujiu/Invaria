import test from 'node:test'
import assert from 'node:assert/strict'
import {compile} from '../model.mjs'
import {extract} from '../facts.mjs'
import {project,reflective} from './reflective-cases.mjs'

for(const lang of reflective) {
  test(lang+' binds a literal reflective call only to the resolved class/module and method',()=>{
    for(const action of ['Reserve','Hold',null,'missing']) {
      const {input,file}=project(lang,action)
      const m=compile(input)
      const calls=m.facts.calls.filter(c=>c.file===file)
      if(!action||action==='missing') {
        assert.equal(calls.length,0)
        assert(m.diagnostics.some(d=>d.status==='unknown'))
      } else {
        assert.deepEqual(m.diagnostics.map(d=>d.rule),action==='Reserve'?[]:['PRIVATE_ENTRY'])
        assert.equal(calls.length,1)
        assert.equal(calls[0].proof.kind,'reflection')
        assert(calls[0].to.endsWith('#'+action))
      }
    }
  })
  test(lang+' mismatched arity and shadowing cannot validate a reflection target',()=>{
    for(const change of ['arity','shadow']) {
      const {input,file}=project(lang,'Reserve')
      if(change==='arity')input.sources[file]=input.sources[file]
        .replace(lang==='php'?'$sku, $qty)':lang==='ruby'?':Reserve, sku, qty)':'{sku, qty}',
          lang==='php'?'$sku)':lang==='ruby'?':Reserve, sku)':'{sku}')
      else if(lang==='csharp')input.sources[file]=input.sources[file].replace('typeof(Inventory)','typeof(Unknown)')
      else if(lang==='php')input.sources[file]+='\nfunction call_user_func($fn,$a,$b){return true;}'
      else input.sources[file]+='\nmodule Inventory\n  def self.public_send(key,sku,qty)\n    true\n  end\nend'
      const m=compile(input)
      assert(!m.facts.calls.some(c=>c.file===file&&c.proof?.kind==='reflection'),change)
      assert(m.diagnostics.some(d=>d.status==='unknown'),change+json(m))
    }
  })
}
const json=m=>JSON.stringify(m.diagnostics)
test('PHP imports can shadow the unqualified reflective builtin',()=>{
  const {input,file}=project('php','Reserve')
  input.sources[file]=input.sources[file].replace('namespace Shop;',String.raw`namespace Shop;
use function Other\Dispatch as CALL_USER_FUNC;`)
  const m=compile(input)
  assert(!m.facts.calls.some(c=>c.file===file&&c.proof?.kind==='reflection'))
  assert(m.diagnostics.some(d=>d.status==='unknown'),json(m))
})
test('other dynamic selectors, conditionals and unexpanded macros stay explicit in CST profiles',()=>{
  for(const [ext,source] of [
    ['kt','package orders\nfun run(t:String){ Class.forName(t).getDeclaredMethod("reserve") }\n'],
    ['scala','object Orders { def run(t:String) = Class.forName(t).getMethod("reserve") }'],
    ['swift','func x(){ #reserve("tea") }'],
    ['swift','func x(){ let s = NSSelectorFromString("Reserve") }'],
    ['dart',"import 'dart:mirrors';\nvoid call(Object obj) { reflect(obj).invoke(#reserve,[]); }"],
    ['cs','#if SPECIAL\nclass Orders {}\n#endif\n'],
    ['cs','class Writer { public void Force(){} void f(Writer w){w.Force();} }'],
    ['php','<?php function run($method) { return call_user_func_array($method, []); }'],
    ['rb','def run(target, key)\n  target.__send__(key, 0)\nend'],
    ['lua','local f = load("unknown")\nf()']
  ]){
    const g=extract({['src/example.'+ext]:source})
    assert(g.problems.some(p=>!p.message.includes('parse error')),ext+' '+JSON.stringify(g.problems))
  }
})
