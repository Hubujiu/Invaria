import assert from 'node:assert/strict'
import test from 'node:test'
import {compile} from '../model.mjs'
import {callable,callableLanguages} from './callable-cases.mjs'
import {snapshot} from '../snapshot.mjs'
import {root} from './fixture.mjs'
import path from 'node:path'

for(const lang of callableLanguages) {
  test(lang+' function values point to real declaration and invocation, with no invented conditional edges',()=>{
    for(const choice of ['Reserve','Hold','choice']){
      const {input,file}=callable(lang,choice)
      const m=compile(input)
      const calls=m.facts.calls.filter(c=>c.file===file)
      const rules=m.diagnostics.map(d=>d.rule)
      assert.deepEqual(rules,choice==='Reserve'?[]:choice==='Hold'?['PRIVATE_ENTRY']:['UNRESOLVED'],
        JSON.stringify(m.diagnostics))
      const line=input.sources[file].split('\n').findIndex(l=>l.includes('action ='))+1
      const conditional=choice==='choice'
      const site=conditional?m.diagnostics[0]:calls[0]
      assert.equal(calls.length,conditional?0:1)
      assert.equal(site.proof.kind,'dispatch')
      assert.equal(site.proof.origin.line,line)
      assert.equal(site.line,line+1)
      if(conditional) {
        assert.equal(site.status,'unknown')
        assert.deepEqual(site.proof.candidates.map(c=>[c.name,c.surface]).sort(),[['Hold','private'],['Reserve','entry']])
      } else assert(calls[0].to.endsWith('#'+choice))
    }
  })
  test(lang+' escapes, mutation, shadowed receivers and wrong arity cannot certify indirect calls',()=>{
    for(const change of ['escape','mutate','shadow','arity']){
      const {input,file}=callable(lang,'Reserve',change)
      const m=compile(input)
      assert(!m.facts.calls.some(c=>c.file===file && c.proof?.kind==='dispatch'),change+JSON.stringify(m.facts.calls))
      assert(m.diagnostics.some(d=>d.status==='unknown'),change+JSON.stringify(m.diagnostics))
    }
  })
  test(lang+' a direct private call in the selector is not hidden by the conditional callback',()=>{
    const {input,file}=callable(lang,'choice','effect')
    const m=compile(input)
    assert.deepEqual(m.diagnostics.map(d=>d.rule),['PRIVATE_ENTRY','UNRESOLVED'])
    const calls=m.facts.calls.filter(c=>c.file===file)
    assert.equal(calls.length,1)
    assert(calls[0].to.endsWith('#Hold'))
    assert.equal(calls[0].line,m.diagnostics[1].proof.origin.line)
  })
}

test('Kotlin top-level function references respect import alias and retain unsupported references',()=>{
  const input=snapshot(path.join(root,'examples/polyglot/kotlin'))
  const file='src/orders/Checkout.kt'
  const code=input.sources[file].replace('import inventory.Reserve','import inventory.Reserve as Buy')
  input.sources[file]=code.replace('return Reserve(sku, qty)','val pick = ::Buy\n    return pick(sku, qty)')
  const m=compile(input)
  assert.deepEqual(m.diagnostics,[])
  assert(m.facts.calls.some(c=>c.file===file&&c.to.endsWith('#Reserve')&&c.proof?.kind==='dispatch'))
  input.sources[file]=code.replace('return Reserve(sku, qty)','return publish(::Buy, sku, qty)')
  assert(compile(input).diagnostics.some(d=>d.status==='unknown'))
  input.sources[file]=code.replace('return Reserve(sku, qty)','val pick = ::Buy\n    return defer { pick(sku, qty) }')
  const closure=compile(input)
  assert(closure.diagnostics.some(d=>d.status==='unknown'))
  assert(!closure.facts.calls.some(c=>c.file===file))
})

test('Lua bracket dispatch requires a literal, unshadowed module member and correct arity',()=>{
  const input=snapshot(path.join(root,'examples/polyglot/lua'))
  const file='src/orders/checkout.lua'
  const code=input.sources[file]
  for(const [expr,rule] of [['inventory["Reserve"](sku, qty)',null],
    ["inventory['Hold'](sku, qty)",'PRIVATE_ENTRY'],['inventory[sku](sku, qty)','UNRESOLVED'],
    ['inventory["Reserve"](sku)','UNRESOLVED']]) {
    input.sources[file]=code.replace('inventory.Reserve(sku, qty)',expr)
    const m=compile(input)
    assert.deepEqual(m.diagnostics.map(d=>d.rule),rule?[rule]:[])
    assert.equal(m.facts.calls.filter(c=>c.file===file).length,rule==='UNRESOLVED'?0:1)
  }
})

test('Lua module replacement or mutation invalidates callbacks through the same table in another file',()=>{
  for(const edit of ['inventory = other','local alias = inventory\n    alias.Reserve = replace',
    'rawset(inventory, "Reserve", replace)','inventory.Reserve=replace',
    'inventory["Reserve"]=replace','other-file']) {
    const {input,file}=callable('lua','Reserve')
    if(edit==='other-file') input.sources['src/catalog/patch.lua']='local api = require("inventory.api")\napi.Reserve=replace\n'
    else input.sources[file]=input.sources[file].replace('local action',edit+'\n    local action')
    const m=compile(input)
    assert(!m.facts.calls.some(c=>c.file===file),edit)
    assert(m.diagnostics.some(d=>d.status==='unknown'),edit)
  }
})
