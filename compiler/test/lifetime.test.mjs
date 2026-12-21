import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extract } from '../facts.mjs'
import { compile } from '../model.mjs'
import { json } from '../snapshot.mjs'
import { review } from '../pr.mjs'
import { verdict } from '../verdict.mjs'
import { lifetimeFixture } from './lifetime-cases.mjs'

const file='src/checkout.cpp'
const inspect=body=>extract({[file]:'void read(int){} void write(int){}\n'+body})
const from=(facts,caller='checkout')=>facts.calls.filter(c=>c.from===file+'#'+caller)
  .map(c=>[c.resolution??'call',c.to.split('#')[1]])
const errors=facts=>facts.problems.map(p=>p.message)

test('constructor and destructor declarations with no implementation stay unresolved',()=>{
  const g=inspect('struct Guard { Guard(); ~Guard(); }; void checkout(){Guard x;}')
  assert.deepEqual(errors(g),['Unresolved native symbol Guard::Guard','Unresolved native symbol Guard::~Guard'])
  assert.deepEqual(from(g),[])
  assert(g.problems.every(p=>p.proof.origin.line===2))
})

test('materialization controls cleanup, declarations and unevaluated operands do not own objects',()=>{
  const g=inspect(`struct Guard { Guard(int x){write(x);} ~Guard(){read(1);} };
extern Guard x;
using T=decltype(Guard(1));
struct S { static T y; };
void checkout(){Guard(4);}
void cleanup(Guard* p){p->~Guard();}`)
  assert.deepEqual(errors(g),[])
  assert.deepEqual(from(g),[['constructor','Guard::Guard'],['destructor','Guard::~Guard']])
  assert.deepEqual(from(g,'cleanup'),[['explicit-destructor','Guard::~Guard']])
  assert(!g.calls.some(c=>c.from.endsWith('#<module>')))
  assert(!Object.keys(g.exports).some(name=>name.includes('Guard::')))
})

test('selected class template specializations keep distinct bodies and typed identities',()=>{
  const g=inspect(`template<unsigned N> struct Guard { Guard(int x){ read(x); } };
template<> struct Guard<1>{ Guard(int x){write(x);} };
void checkout(){ Guard<1> x(4); Guard<2> y(7); }`)
  assert.deepEqual(errors(g),[])
  assert.deepEqual(from(g),[['constructor','Guard<1>::Guard'],['constructor','Guard<2>::Guard']])
  assert.deepEqual(from(g,'Guard<1>::Guard'),[['call','write']])
  assert.deepEqual(from(g,'Guard<2>::Guard'),[['call','read']])
})

test('template instance budget exhaustion keeps unresolved evidence instead of binding a pattern',()=>{
  const uses=Array.from({length:257},(_,i)=>'Guard<'+i+'> x'+i+'(1);').join('\n')
  const g=inspect('template<unsigned N> struct Guard { Guard(int x){ write(x); } }; void checkout(){\n'+uses+'\n}')
  assert.equal(from(g).length,256)
  assert.deepEqual(errors(g),['Unresolved native symbol Guard<256>::Guard'])
})

test('subobjects of a class template and a base hidden by a same-type member require review',()=>{
  const g=inspect(`struct Guard { ~Guard(){write(2);} };
template<class T> struct Box{ T t; };
void checkout(){ Box<Guard> x{}; }`)
  assert.deepEqual(errors(g),['Unresolved implicit C++ destruction of Box'])
  assert.deepEqual(from(g),[])
  const base=inspect(`struct A { A(){write(1);} A(int){} };
struct B:A { A m; B():m(0){} B(int i):A(i),m(i){} };
void checkout(){B x;}`)
  assert.deepEqual(errors(base),['Unresolved implicit C++ initialization of B'])
  assert.equal(base.problems[0].proof.detail,'A::A')
})

test('stable single-object new supports dispatch while mutable, mixed and placement targets stay blocked',()=>{
  const header=`#include <new>
struct A{virtual ~A()=default; virtual void edit()=0;};
struct B:A{void edit() override{write(1);}};
struct C:A{void edit() override{read(1);}};\n`
  const run=decl=>inspect(header+'void checkout(bool b,void* slot){'+decl+' p->edit(); delete p;}')
  const known=run('A* const p=new B;')
  assert.deepEqual(errors(known),[])
  assert.equal(from(known)[0][0],'virtual-exact')
  assert.deepEqual(from(known,from(known)[0][1]),[['call','write']])
  for(const decl of ['A* p=new B;','A* const p=b?static_cast<A*>(new B):static_cast<A*>(new C);']){
    const g=run(decl)
    assert.deepEqual(errors(g),['Unresolved C++ virtual dispatch edit','Unresolved virtual destructor A'])
    assert.deepEqual(from(g),[])
  }
  const storage=inspect(header+'void checkout(void* slot){A* const p=new(slot) B; p->edit(); p->~A();}')
  assert.deepEqual(errors(storage),['Unresolved C++ virtual dispatch edit','Unresolved virtual destructor ~A'])
  assert.deepEqual(from(storage),[])
})

test('removing a macro build in a PR cannot erase the constructor path it exposes',()=>{
  const {input}=lifetimeFixture('macroGuard')
  const before={...input,analysis:json({clang:{defines:{BYPASS:0},variants:{unsafe:{BYPASS:1}}}})}
  const m=compile(before)
  assert.deepEqual(m.diagnostics.map(d=>[d.variant,d.rule,d.proof.detail]),[['unsafe','PRIVATE_ENTRY','APPLY']])
  const result=review(before,input)
  assert.equal(verdict(result).exit,1)
  assert(result.pr.policy.requiresApproval)
  assert.deepEqual(result.pr.retained.map(d=>d.variant),['unsafe'])
  assert.deepEqual(result.pr.fixed,[])
  assert.equal(json(result),json(review(before,input,{incremental:false})))
})
