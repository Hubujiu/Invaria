import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { root } from './fixture.mjs'
import { extract, reviewExtractor } from '../facts.mjs'
import { project } from '../architecture.mjs'
import { snapshot } from '../snapshot.mjs'
import { routeData } from '../route.mjs'
const sample=snapshot(path.join(root,'examples/polyglot/hybrid'))
const terminal='src/orders/terminal.cs', python='src/orders/checkout.py', body=sample.sources[terminal]
const lookup=reviewExtractor()
function inspect(script,extra={}) {
  const sources={...sample.sources,[terminal]:script,...extra}
  return project({...sample,sources},lookup(sources))
}

test('an exact P/Invoke prototype and Python ctypes converge at one Rust entry and one C write',()=>{
  const model=inspect(body)
  assert.deepEqual(model.diagnostics,[])
  const edge=model.edges.find(e=>e.from==='orders')
  assert.deepEqual(edge.evidence.map(e=>[e.file,e.line,e.column,e.to,e.library]),[
    [python,11,12,'src/inventory/mod.rs#Reserve','libwarehouse.so'],
    [terminal,12,16,'src/inventory/mod.rs#Reserve','libwarehouse.so']])
  assert.equal(edge.evidence[1].resolution,'pinvoke')
  assert(!model.facts.symbols.find(s=>s.name==='Submit'))
  assert.equal(model.entities[0].paths[0].calls.length,2)
  assert.deepEqual(model.facts,extract(Object.fromEntries(Object.entries(sample.sources).reverse())))
  assert.equal(routeData(model,'stock','Reserve').sites.at(-1).file,'src/inventory/hold.c')
})
test('private native alias, qualified callsite and explicit attribute identity are checked',()=>{
  const hidden=inspect(body.replace('"Reserve"','"Hold"'))
  assert.deepEqual(hidden.diagnostics.map(d=>[d.rule,d.file,d.line,d.column]),[['PRIVATE_ENTRY',terminal,12,16]])
  const ns='System.Runtime.InteropServices.'
  const qualified=body.replace(/^using .*\n/,'').replace('[DllImport(','['+ns+'DllImportAttribute(')
    .replace('CallingConvention.Cdecl',ns+'CallingConvention.Cdecl').replace('return Submit','return Terminal.Submit')
  assert.deepEqual(inspect(qualified).diagnostics,[])
  assert.equal(inspect(qualified).facts.calls.at(-1).resolution,'pinvoke')
  const simple=body.replace('EntryPoint = "Reserve", ','').replaceAll('Submit','Reserve')
  assert.deepEqual(inspect(simple).diagnostics,[])
})
test('unsupported signatures, indirection, shadow attributes and mismatched libraries do not create a guessed call',()=>{
  for(const [from,to] of [
    ['"Reserve"','"Missing"'],['"Reserve"','name'],['"libwarehouse.so"','"other.so"'],
    ['"libwarehouse.so"','"../libwarehouse.so"'],['"libwarehouse.so"','path'],
    ['Cdecl','StdCall'],['Cdecl','Winapi'],['true','false'],['true','true, SetLastError=true'],
    ['int Submit','bool Submit'],['int Submit','long Submit'],['Submit(int sku','Submit(ref int sku'],
    ['Submit(int sku','Submit(uint sku'],['Submit(sku, qty)','Submit(sku)'],['Submit(sku, qty)','Submit(ref sku, qty)'],
    ['Submit(sku, qty)','Call(Submit)'],['DllImport','LibraryImport'],['DllImport','MyImport'],
    ['using System.Runtime.InteropServices;','']
  ]) {
    const m=inspect(body.replace(from,to))
    assert(m.diagnostics.some(d=>d.rule==='UNRESOLVED'),from+' → '+to)
    assert(!m.facts.calls.some(c=>c.file===terminal),from+' → '+to)
  }
  for(const shadow of ['class DllImportAttribute {}','enum CallingConvention {Cdecl}','using DllImport=Foo;']) {
    const m=inspect(body,{'src/orders/fake.cs':shadow})
    assert(m.diagnostics.some(d=>d.rule==='UNRESOLVED'))
    assert(!m.facts.calls.some(c=>c.file===terminal))
  }
  const dynamic=inspect(body.replace('Submit(sku, qty)','NativeLibrary.GetExport(handle, name)'))
  assert(dynamic.facts.problems.some(p=>p.message.includes('Dynamic dispatch')))
  assert.deepEqual(inspect(body).diagnostics,[])
})
