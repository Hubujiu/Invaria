import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { root } from './fixture.mjs'
import { extract } from '../facts.mjs'
import { route } from '../route.mjs'
import { project } from '../architecture.mjs'
import { snapshot } from '../snapshot.mjs'
import { variations } from './variations.mjs'

const sample = snapshot(path.join(root,'examples/polyglot/interop'))
const checkout = 'src/orders/checkout.rs'
const api = 'src/inventory/api.cpp'
const original = sample.sources[checkout]
const vs = variations('interop',original)
function build(changes) {
  const sources = {...sample.sources,...changes}
  return project({...sample,sources},extract(sources))
}

test('Rust link_name → C++ extern → C → exact storage, no name-only join', () => {
  const m = build({'src/others.cpp':'namespace unrelated { int Reserve(int x, int y) { return x+y; } }'})
  assert.deepEqual(m.diagnostics.map(d=>d.rule),['UNOWNED'])
  assert.deepEqual(m.facts.calls.map(c=>[c.file,c.to,c.via]), [
    [api,'src/inventory/hold.c#Hold',{abi:'C',name:'Hold',signature:'i32(i32,i32)'}],
    [checkout,api+'#Reserve',{abi:'C',name:'Reserve',signature:'i32(i32,i32)'}]
  ])
  assert.match(route(m,'stock','Reserve'),/CALL src\/orders\/checkout.rs:8 \[C ABI Reserve i32\(i32,i32\)\]/)
  assert.equal(m.facts.accesses.find(a=>a.kind==='write').binding,'src/ledger/data.c#Stock')
})

test('Rust FFI state alias, borrowed pointer, ABI shape and hidden entry share the gate', () => {
  const direct = build({[checkout]:vs.direct})
  assert.deepEqual(direct.diagnostics.map(d=>[d.rule,d.file,d.line,d.column]),[['OWNER_WRITE',checkout,10,14]])
  const edge = direct.facts.accesses.find(a=>a.file===checkout)
  assert.deepEqual(edge.via,{abi:'C',name:'Stock',signature:'[i32;2]'})
  assert.deepEqual(build({[checkout]:vs.uncertain}).diagnostics.map(d=>d.rule),['UNCERTAIN'])
  assert.deepEqual(build({[checkout]:vs.privateCall}).diagnostics.map(d=>d.rule),['PRIVATE_ENTRY'])
  const mismatch = build({[checkout]:vs.direct.replace('[i32; 2]','[i32; 5]')})
  assert.match(mismatch.facts.problems[0].message,/incompatible/)
  assert(!mismatch.facts.accesses.some(a=>a.file===checkout))
})

test('ABI absence, mangling, unknown ABI, signedness, arity and duplicates do not become calls', () => {
  for (const changes of [
    {[checkout]:original.replace('"Reserve"','"Deleted"')},
    {[api]:sample.sources[api].replace('extern "C" int Reserve','int Reserve')},
    {[checkout]:original.replace('"C"','"system"')},
    {[checkout]:original.replace('sku: i32','sku: u32')},
    {[checkout]:original.replace(', qty: i32','')},
    {[checkout]:original.replace('sku: i32','sku: *const i32')},
    {'src/catalog/also.c':'int Reserve(int s, int q) { return s + q; }'}
  ]) {
    const model = build(changes)
    assert(model.diagnostics.some(d=>d.rule==='UNRESOLVED'),JSON.stringify(changes))
    assert(!model.facts.calls.some(c=>c.file===checkout))
  }
})

test('C caller accepts explicit Rust ABI exports only and honors symbol renaming', () => {
  const c = 'src/orders/checkout.c', rs = 'src/inventory/lib.rs'
  for (const [prefix, name, pass] of [
    ['#[no_mangle] pub extern "C"', 'Reserve', true],
    ['#[unsafe(no_mangle)] pub extern "C"', 'Reserve', true],
    ['#[unsafe(export_name = "Reserve")] pub extern "C"', 'create_hold', true],
    ['pub extern "C"', 'Reserve', false],
    ['#[no_mangle] pub', 'Reserve', false],
    ['pub', 'Reserve', false]
  ]) {
    const g = extract({[c]:'int Reserve(int); int Checkout(int n) {return Reserve(n);}',
      [rs]:prefix+' fn '+name+'(n:i32)->i32 { n }'})
    assert.equal(g.problems.length===0,pass)
    assert.deepEqual(g.calls.map(x=>x.to),pass?[rs+'#'+name]:[])
  }
})

test('foreign binding results do not depend on file enumeration', () => {
  const reverse = Object.fromEntries(Object.entries(sample.sources).reverse())
  assert.deepEqual(extract(sample.sources),extract(reverse))
})

test('foreign symbols resolve through Rust modules and use aliases, never just the short name',()=>{
  const wire='src/catalog/wire.rs'
  const bindings=[
    'extern "C" {',
    '    #[link_name="Stock"] pub static mut VIEW: [i32; 2];',
    '    #[link_name="Reserve"] pub fn call(sku:i32, qty:i32)->i32;',
    '}',
    'pub mod raw {extern "C" {#[link_name="Hold"] pub fn call(sku:i32, qty:i32)->i32;}}'
  ].join('\n')
  const order=[
    'use crate::catalog::wire::{VIEW as stock,call as submit};',
    'pub fn Checkout(sku:i32,qty:i32)->i32 {',
    '    unsafe { stock[0]=0; submit(sku,qty) }',
    '}'
  ].join('\n')
  const direct=build({[wire]:bindings,[checkout]:order})
  assert.deepEqual(direct.diagnostics.map(d=>[d.rule,d.file,d.line]),[['OWNER_WRITE',checkout,3]])
  assert.equal(direct.facts.calls.find(c=>c.file===checkout).to,api+'#Reserve')
  const hidden=build({[wire]:bindings,[checkout]:order.replace('stock[0]=0; submit','crate::catalog::wire::raw::call')})
  assert.deepEqual(hidden.diagnostics.map(d=>d.rule),['PRIVATE_ENTRY'])
  assert.equal(hidden.facts.calls.find(c=>c.file===checkout).to,'src/inventory/hold.c#Hold')
})

test('wrong use-site arity and non-SysV function declarations never become ABI edges',()=>{
  for(const changes of [
    {[checkout]:original.replace('reserve_native(sku, qty)','reserve_native(sku)')},
    {[api]:sample.sources[api].replace('int Reserve','__attribute__((ms_abi)) int Reserve')},
    {[checkout]:'#[cfg(unix)]\n'+original}
  ]){
    const m=build(changes)
    assert(m.diagnostics.some(d=>d.rule==='UNRESOLVED'))
    assert(!m.facts.calls.some(c=>c.file===checkout))
  }
})

test('qualified C pointers and lengths match Rust, mutability cannot be silently changed',()=>{
  const c='src/owner/data.c', rs='src/orders/client.rs'
  const sources={
    [c]:'#include <stddef.h>\nint total(const int *a, size_t n) { return a[n-1]; }',
    [rs]:'extern "C" { fn total(a:*const i32, n:usize)->i32; }\n'+
      'pub fn count(a:&[i32])->i32 { unsafe {total(a.as_ptr(),a.len())} }'
  }
  const g=extract(sources)
  assert.deepEqual(g.problems,[])
  assert.equal(g.calls[0].via.signature,'i32(*const i32,u64)')
  const bad=extract({...sources,[rs]:sources[rs].replace('*const','*mut')})
  assert.match(bad.problems[0].message,/incompatible/)
  assert.equal(bad.calls.length,0)
})

const bridge = snapshot(path.join(root,'examples/polyglot/bridge'))
const order = 'src/orders/checkout.py'
const script = bridge.sources[order]
function pythonNative(body) {
  const sources = {...bridge.sources,[order]:body}
  return project({...bridge,sources},extract(sources))
}

test('explicit ctypes prototypes bridge Python → Rust → C++ → C, including state binding and private access',()=>{
  const example = pythonNative(script)
  assert.deepEqual(example.diagnostics,[])
  assert.deepEqual(example.facts.calls.map(x=>[x.file,x.to,x.via.name]),[
    [api,'src/inventory/hold.c#Hold','Hold'],
    ['src/inventory/mod.rs',api+'#Validate','Validate'],
    [order,'src/inventory/mod.rs#Reserve','Reserve']
  ])
  const output=route(example,'stock','Reserve')
  assert.match(output,/CALL src\/orders\/checkout\.py:11 \[C ABI Reserve/)
  assert.match(output,/VIA src\/inventory\/api\.cpp:6 \[C ABI Hold/)
  assert.match(output,/WRITE via Reserve → Validate → Hold src\/inventory\/hold\.c:6/)
  const {direct,uncertain,privateCall}=variations('bridge',script)
  const bad = pythonNative(direct)
  assert.deepEqual(bad.diagnostics.map(d=>[d.rule,d.line,d.column]),[['OWNER_WRITE',12,5]])
  assert.deepEqual(bad.facts.accesses.find(a=>a.file===order).via,{abi:'C',name:'Stock',signature:'[i32;2]'})
  assert.deepEqual(pythonNative(uncertain).diagnostics.map(d=>d.rule),['UNCERTAIN'])
  assert.deepEqual(pythonNative(privateCall).diagnostics.map(d=>d.rule),['PRIVATE_ENTRY'])
})

test('ctypes requires a static library, complete compatible prototypes and unambiguous declarations',()=>{
  const short = script.replace('reserve = library.Reserve\n','').replaceAll('reserve.', 'library.Reserve.')
    .replace('return reserve(', 'return library.Reserve(')
  assert.deepEqual(pythonNative(short).diagnostics,[])
  const wrong = [
    script.replace('"./libwarehouse.so"', 'get_library()'),
    script.replace('library.Reserve','getattr(library, "Reserve")'),
    script.replace('reserve.argtypes = (ffi.c_int32, ffi.c_int32)',''),
    script.replace('reserve.restype = ffi.c_int32',''),
    script.replace('reserve.restype = ffi.c_int32','reserve.restype = None'),
    script.replace('return reserve(sku, qty)','return reserve(sku)'),
    script.replace('return reserve(sku, qty)','return reserve(*(sku,qty))'),
    script.replace('ffi.c_int32,','ffi.c_uint32,'),
    script.replace('ffi.c_int32,','ffi.c_wchar,'),
    script.replace('library.Reserve','library.no_such_function'),
    script + '\nlib2 = ffi.CDLL("./another.so")',
    script + '\nreserve.restype = ffi.c_uint32',
    script + '\nlibrary = None',
    variations('bridge',script).direct.replace(' * 2)', ' * 3)'),
    variations('bridge',script).direct.replace('"Stock"', 'label')
  ]
  for(const body of wrong) {
    const model=pythonNative(body)
    assert(model.diagnostics.some(d=>d.rule==='UNRESOLVED'),body)
  }
})

test('ctypes scalar reads, foreign writes, lexical shadows and ambiguous escapes are distinguished',()=>{
  const prepare = input => extract({
    'src/ledger/qty.c':'int quantity = 12;',
    [order]:'import ctypes as ffi\nlib=ffi.CDLL("libsample.so")\nunits=ffi.c_int.in_dll(lib,"quantity")\n'+input
  })
  const g=prepare('def edit():\n    units.value -= 3\n    return units.value\ndef local(units):\n    units.value = 99')
  assert.deepEqual(g.problems,[])
  assert.deepEqual(g.accesses.map(a=>[a.kind,a.line]),[['write',5],['read',6]])
  assert.deepEqual(prepare('def leak():\n    return units').accesses.map(a=>a.kind),['unknown'])
  assert(prepare('def leak():\n    return lib').problems.length)
  assert(prepare('lib.quantity = 23').problems.length)
  assert(prepare('ffi.memset(0,0,8)').problems.length)
})
