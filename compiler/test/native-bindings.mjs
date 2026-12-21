import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { root } from './fixture.mjs'
import { snapshot, json } from '../snapshot.mjs'
import { extract } from '../facts.mjs'
import { draft } from '../architecture.mjs'
import { route } from '../route.mjs'
import { compile } from '../model.mjs'
import { review } from '../pr.mjs'

const sample=lang=>snapshot(path.join(root,'examples/polyglot',lang))
test('Clang follows constant local function pointers and distinguishes real builtins',()=>{
  const body=`#include <stdarg.h>
int Stock[2];
void Hold(int i){ Stock[i]--; }
void run(int n, ...) {
    void (*const alias)(int)=&Hold;
    alias(1);
    (*alias)(0);
    va_list var;
    va_start(var,n);
    va_end(var);
}
`
  for(const ext of ['c','cpp']){
    const file='src/orders/entry.'+ext
    const g=extract({[file]:body})
    assert.deepEqual(g.problems,[])
    assert.deepEqual(g.calls.map(x=>[x.from,x.to,x.resolution,x.line]),[6,7].map(i=>[file+'#run',file+'#Hold','const-pointer',i]))
    const bad=extract({[file]:body.replace('*const alias','*alias')})
    assert(bad.problems.some(p=>/indirect/i.test(p.message)))
    assert(!bad.calls.some(c=>c.resolution==='const-pointer'))
  }
  const fake=extract({'src/x.c':'void __builtin_not_a_real_builtin(void); void f(void){ __builtin_not_a_real_builtin(); }'})
  assert(fake.problems.length)
})
test('a callback table stores addresses. It cannot authorize a write or create a phantom call',()=>{
  const base=sample('c')
  const file='src/orders/callbacks.c'
  const code=`#include "../inventory/api.h"
struct Entry { int (*action)(int, int); };
static const struct Entry table[]={{Hold}};
`
  const m=compile({...base,sources:{...base.sources,[file]:code}})
  assert.deepEqual(m.facts.references.map(r=>[r.file,r.line,r.to,r.container]),[
    [file,3,'src/inventory/api.c#Hold','table']])
  assert(!m.facts.calls.some(x=>x.file===file))
  assert.deepEqual(m.diagnostics.map(d=>d.rule).sort(),['PRIVATE_ENTRY','UNCERTAIN'])
  assert.equal(m.edges.flatMap(e=>e.evidence).filter(e=>e.kind==='reference').length,1)
  const d=m.diagnostics.find(d=>d.rule==='UNCERTAIN')
  assert.deepEqual(d.trace.map(t=>t.line),[3,11])
  assert(m.edges.flatMap(e=>e.evidence).some(e=>e.kind==='reference'&&e.diagnostic===d.id))
  const invoked=extract({...base.sources,[file]:code+'int run(){return table[0].action(1,2);}\n'})
  assert.deepEqual(invoked.problems,[])
  assert(!invoked.references?.length)
  const call=invoked.calls.find(x=>x.file===file)
  assert.equal(call.to,'src/inventory/api.c#Hold')
  assert.equal(call.proof.detail,'table[0].action')
  assert.equal(call.proof.origin.line,3)
  assert.equal(call.resolution,'const-table')
})
test('Rust let-else, match, Option closures, captured references and mutable guards bind only in their lexical bodies',()=>{
  const file='src/orders/reserve.rs'
  const g=extract({[file]:`use std::sync::{Mutex, atomic::{AtomicI32, Ordering}};
static STOCK: [AtomicI32;1]=[AtomicI32::new(12)];
static HELD: Mutex<[i32;1]> = Mutex::new([0]);
fn update(i:usize) {
    let v = AtomicI32::new(0);
    if let Some(v) = STOCK.get(i) { v.store(7,Ordering::Relaxed); }
    v.store(0,Ordering::Relaxed);
    let Some(row) = STOCK.get(i) else {return;};
    row.fetch_sub(2,Ordering::Relaxed);
    match STOCK.get(i) { Some(x) => x.store(6,Ordering::Relaxed), None => () }
    STOCK.first().map(|x|x.load(Ordering::Relaxed));
    if let Ok(mut lock) = HELD.try_lock() {lock[0] += 1;}
    STOCK.first().map(|x| std::hint::black_box(x));
    match STOCK.get(i) { Some(x) if i>1 => x.store(0,Ordering::Relaxed), _=>() }
}`})
  assert.deepEqual(g.problems,[])
  assert.deepEqual(g.accesses.map(a=>[a.line,a.kind]),[
    [6,'write'],[9,'write'],[10,'write'],[11,'read'],[12,'write'],[13,'unknown'],[14,'unknown']])
})
test('immutable Rust aliases preserve both ordinary and foreign targets, mutable or escaped functions remain blocked',()=>{
  const base=sample('interop')
  const file='src/orders/checkout.rs'
  const make=expr=>compile({...base,sources:{...base.sources,
    [file]:base.sources[file].replace('reserve_native(sku, qty)',expr)}})
  const m=make('let call = reserve_native; call(sku, qty)')
  assert.deepEqual(m.diagnostics,[])
  assert.equal(m.facts.calls.at(-1).resolution,'immutable-alias')
  assert.equal(m.facts.calls.at(-1).via.name,'Reserve')
  for(const code of ['let mut f = reserve_native; f(sku,qty)','let f = reserve_native; f(sku)',
      'let f = reserve_native; std::hint::black_box(f); f(sku,qty)']) {
    assert(make(code).diagnostics.some(d=>d.rule==='UNRESOLVED'),code)
  }
})
test('go/types resolves concrete pointer/value receivers, generics and method values. Open interfaces require review',()=>{
  const base=sample('go')
  const inventory=Object.keys(base.sources).find(f=>f.startsWith('src/inventory/'))
  const order='src/orders/checkout.go'
  const policy=json({...JSON.parse(base.policy),entities:{
    stock:{binding:'ledger#Stock',owner:'inventory',public:['Book.Reserve']}}})
  const api=`package inventory
import "ledger"
type Book struct{}
type Counter struct{}
func (b *Book) Reserve(s string, n int) bool { return n>0 && b.Hold(s,n) }
func (Book) Hold(s string, n int) bool { if ledger.Stock[s]<n{return false}; ledger.Stock[s]-=n; return true }
func (Counter) Reserve(s string,n int) bool {return false}
func Accept[T any](v T) T {return v}`
  const shop=`package orders
import "inventory"
func Checkout(s string, n int) bool {
  b := inventory.Book{}
  reserve := b.Reserve
  return reserve(s,n)
}`
  const use=(b,extra='')=>({...base,policy,sources:{...base.sources,[order]:b,[inventory]:api+extra}})
  const valid=use(shop)
  const m=compile(valid)
  assert.deepEqual(m.diagnostics,[])
  assert.match(route(m,'stock','Book.Reserve'),/Book\.Reserve → Book\.Hold/)
  assert.deepEqual(draft(m.facts,m.sources).entities.Stock.public,['Book.Reserve'])
  const hidden=compile(use(shop.replace('b.Reserve','b.Hold')))
  assert.deepEqual(hidden.diagnostics.map(d=>d.rule),['PRIVATE_ENTRY'])
  const other=compile(use(shop.replace('inventory.Book','inventory.Counter')))
  assert.deepEqual(other.diagnostics.map(d=>d.rule),['PRIVATE_ENTRY'])
  const exact=compile(use(shop.replace('reserve := b.Reserve',
    'var api interface{ Reserve(string,int) bool } = &b\n  reserve := api.Reserve')))
  assert.deepEqual(exact.diagnostics,[])
  assert.equal(exact.facts.calls.find(c=>c.file===order).proof.kind,'dispatch')
  const uncertain=compile(use(shop.replace('reserve := b.Reserve',
    'var api interface{ Reserve(string,int) bool } = &b\n  if n<1 { api=inventory.Counter{} }\n  reserve := api.Reserve')))
  assert(uncertain.facts.problems.some(p=>p.message.includes('interface dispatch')))
  assert(!uncertain.facts.calls.some(c=>c.file===order))
  const generic=compile(use(shop,'\nfunc identity() int {return Accept[int](1)}'))
  assert(generic.facts.calls.some(c=>c.to===inventory+'#Accept'))
  assert.deepEqual(generic.diagnostics,[])
  const dropped=review(valid,{...valid,sources:{...valid.sources,[inventory]:api.replace('b.Hold(s,n)','true')}})
  assert(dropped.diagnostics.some(d=>d.rule==='LOST_WRITE_PATH'))
})
