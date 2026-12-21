import {test} from 'node:test'
import assert from 'node:assert/strict'
import {extract} from '../facts.mjs'
import {compile} from '../model.mjs'
import {fixture} from './lambda-copy-cases.mjs'

const file='src/use.cpp'

test('a generated copy checks bases, concrete template fields and owned captures without guessing an overload',()=>{
  const facts=extract({[file]:`void write(int){}
struct Job{Job()=default; Job(const Job&){write(1);}};
struct Action:Job{};
template<class T>struct Box{T value;};
void run(){
    Action a; auto b=a;
    Box<Job> u; auto v=u;
    Box<Job*> p; auto q=p;
    auto j=[copy=Job{}]{}; auto k=j;
    (void)sizeof(decltype(j)(j));
}`})
  assert.deepEqual(facts.calls.map(c=>c.from),[file+'#Job::Job'])
  assert.deepEqual(facts.problems.map(p=>p.line),[6,7,9])
  for(const p of facts.problems){
    assert.equal(p.proof.detail,'Job')
    assert.equal(p.proof.origin.line,2)
    assert.equal(p.message,'Unresolved implicit C++ subobject copy')
  }
})

test('macro init-captures keep exact constructors, operand calls and an independent implicit copy',()=>{
  const facts=extract({[file]:`void write(int){} int read(int n){return n;}
struct Job{Job(int n){write(n);} Job(const Job&){write(1);}};
#define BUILD(N, A) [one=Job{read(N)}, two=Job{read(N)}, A]{}
void run(Job &item){
    auto f=BUILD(3,item);
}`})
  assert.deepEqual(facts.problems.map(p=>[p.message,p.line]),[['Unresolved implicit C++ capture copy',5]])
  const calls=facts.calls.filter(c=>c.from===file+'#run')
  assert.deepEqual(calls.map(c=>[c.resolution||c.to,c.proof.occurrence||1]),[
    ['constructor',1],[file+'#read',1],['constructor',2],[file+'#read',2]])
  assert(calls.every(c=>c.proof.detail==='BUILD'&&c.proof.origin.line===3))
})

test('a value capture can copy before any invocation while pointers, references and discarded code stay inert',()=>{
  for(const [id,rule] of [
    ['lambdaObjectMove','UNRESOLVED'],['lambdaMoveFallback','UNRESOLVED'],['lambdaNestedCopy','UNRESOLVED'],
    ['lambdaInitCopy','PRIVATE_ENTRY'],['lambdaInitMove','PRIVATE_ENTRY'],['lambdaRefCopy'],['lambdaPtrCopy'],
    ['lambdaDefaultCopy'],['lambdaDiscardedCopy'],['lambdaMoveOnly']
  ]){
    const {input,client}=fixture(id)
    const model=compile(input)
    assert.deepEqual(model.diagnostics.map(d=>[d.rule,d.file,d.line]),rule?[[rule,client,4]]:[],id)
    assert(!model.facts.calls.some(c=>c.resolution==='lambda'),id)
  }
})
