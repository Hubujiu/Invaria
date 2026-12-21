import {test} from 'node:test'
import assert from 'node:assert/strict'
import {extract} from '../facts.mjs'
import {compile} from '../model.mjs'
import {review} from '../pr.mjs'
import {json} from '../snapshot.mjs'
import {verdict} from '../verdict.mjs'
import {fixture} from './lambda-cases.mjs'

const file='src/use.cpp'
const inspect=source=>extract({[file]:'void read(int){} void write(int){}\n'+source})
const messages=g=>g.problems.map(p=>p.message)
const from=(g,id)=>g.calls.filter(c=>c.from===id).map(c=>c.to)
const run=file+'#run'

test('generic closure calls use the selected concrete operator body, once per specialization',()=>{
  const g=inspect(`void run(){
    auto f=[](auto q){if constexpr(sizeof(q)==sizeof(int)) read(q); else write(q);};
    auto copy=f;
    f(1); copy(2); copy(3L);
  }`)
  assert.deepEqual(messages(g),[])
  const [first,second,last]=from(g,run)
  assert.equal(first,second)
  assert.notEqual(first,last)
  assert.deepEqual(from(g,first),[file+'#read'])
  assert.deepEqual(from(g,last),[file+'#write'])
  assert(g.calls.filter(c=>c.from===run).every(c=>c.resolution==='lambda'&&c.proof.origin.line===3))
  assert(!Object.values(g.exports).includes(first))
})

test('two lambda operators introduced by one macro retain separate identities despite identical Clang USRs',()=>{
  const g=inspect(`#define BOTH() []{read(1);}(); []{write(2);}()
void run(){BOTH();}`)
  assert.deepEqual(messages(g),[])
  const [a,b]=from(g,run)
  assert.notEqual(a,b)
  assert.deepEqual(from(g,a),[file+'#read'])
  assert.deepEqual(from(g,b),[file+'#write'])
  assert(g.calls.every(c=>c.proof.detail==='BOTH'&&c.proof.origin.line===2))
})

test('init-captures and captured references distinguish writes through aliases from edits of copies',()=>{
  const g=inspect(`int Stock[1]{4};
void run(){
    int& value=Stock[0];
    auto copy=[value]()mutable{value--;};
    auto ref=[&value]{value--;};
    auto direct=[v=Stock[0]]()mutable{v--;};
    auto alias=[&v=Stock[0]]{v--;};
    auto pointer=[p=Stock]{p[0]--;};
    copy(); ref(); direct(); alias(); pointer();
}`)
  assert.deepEqual(messages(g),[])
  const [,ref,,alias,pointer]=from(g,run)
  assert.deepEqual(g.accesses.map(a=>[a.kind,a.from,a.line]),[
    ['read',run,5],['write',ref,6],['read',run,7],['write',alias,8],['write',pointer,9]])
  assert(g.accesses.every(a=>a.binding===file+'#Stock'))
})

test('initializers still execute when the selected constexpr arm is empty or unbraced',()=>{
  const g=inspect(`void run(){
    if constexpr (write(1); false) write(2); else read(3);
    if constexpr (const bool on=true; on) read(4); else write(5);
    if constexpr (false) write(6); else if constexpr (true) read(7);
    goto force; if(false){force: write(8);}
}`)
  assert.deepEqual(messages(g),[])
  assert.deepEqual(g.calls.map(c=>[c.line,c.to.split('#')[1]]),[[3,'write'],[3,'read'],[4,'read'],[5,'read'],[6,'write']])
})

test('an entire macro can select an unbraced constexpr arm without pruning an ordinary if',()=>{
  const g=inspect(`#define SELECT(X) if constexpr(X) write(1); else read(2)
#define BOTH(X) if(X) write(3); else read(4)
void run(){SELECT(false); BOTH(false);}`)
  assert.deepEqual(messages(g),[])
  assert.deepEqual(g.calls.map(c=>[c.proof.detail,c.to.split('#')[1]]),[
    ['SELECT','read'],['BOTH','write'],['BOTH','read']])
})

test('exhausting the closure specialization budget leaves an explicit unresolved call',()=>{
  const calls=Array.from({length:257},(_,i)=>'accept(Tag<'+i+'>{});').join('\n')
  const g=inspect('template<int N> struct Tag{}; void run(){auto accept=[](auto){read(1);};\n'+calls+'\n}')
  assert.deepEqual(messages(g),['C++ closure specialization budget exceeded'])
  assert.equal(g.problems[0].line,259)
  assert.equal(from(g,run).length,256)
})

test('a known specialization cannot discharge an independent escape through std::function',()=>{
  const g=inspect(`#include <functional>
void run(int n){
    auto act=[](auto x){if constexpr(sizeof(x)==sizeof(int)) read(x); else write(x);};
    std::function<void(long)> delayed=act;
    act(n);
    delayed(n);
}`)
  assert.deepEqual(messages(g),['Unresolved C++ closure escape'])
  assert.equal(g.problems[0].proof.origin.line,4)
  assert.equal(g.problems[0].line,5)
  assert.deepEqual(from(g,from(g,run)[0]),[file+'#read'])
  assert(!g.calls.some(c=>c.to===file+'#write'))
})

test('only a verified forwarding body can supply a lambda edge',()=>{
  const g=inspect(`#include <algorithm>
namespace app { template<class F> void invoke(F){} }
struct Job {void operator()(){read(1);}};
void run(int* items){
    Job task; task();
    std::sort(items,items+2,[](int a,int b){return a<b;});
    app::invoke([]{write(0);});
}`)
  assert(messages(g).includes('Unresolved C++ closure escape'))
  assert(!g.calls.some(c=>c.resolution==='lambda'||c.to===file+'#write'))
  assert.deepEqual(from(g,run),[file+'#operator()'])
  assert(!g.problems.some(p=>p.line===6))
})

test('a PR cannot drop the variant that activates a constexpr initializer',()=>{
  const {input}=fixture('constexprInitOff')
  const base={...input,analysis:json({clang:{defines:{BYPASS:0},variants:{unsafe:{BYPASS:1}}}})}
  const result=review(base,input)
  assert.deepEqual(compile(base).diagnostics.map(d=>[d.variant,d.rule]),[['unsafe','PRIVATE_ENTRY']])
  assert.equal(verdict(result).exit,1)
  assert(result.pr.policy.requiresApproval)
  assert.deepEqual(result.pr.retained.map(d=>d.variant),['unsafe'])
  assert.deepEqual(result.pr.fixed,[])
})
