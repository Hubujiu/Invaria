import {test} from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {snapshot,json} from '../snapshot.mjs'
import {compile} from '../model.mjs'
import {extract} from '../facts.mjs'
import {review} from '../pr.mjs'
import {analysisOptions} from '../analysis.mjs'
import {selectVariant,verdict} from '../verdict.mjs'
import {route,routeData} from '../route.mjs'
import {plain,summary,sarif} from '../report.mjs'
import {navigatorFor} from '../query.mjs'
import {root} from './fixture.mjs'
import {cppVirtual,virtualKinds} from "./native-cases.mjs"
const base=snapshot(path.join(root,'examples/polyglot/c'))
const order='src/orders/checkout.c', header='src/orders/actions.h', api='src/inventory/api.c'
const defaultPolicy=base.policy
const config=variants=>json({clang:{defines:{FAST:0},variants}})
const analysis=config({fast:{FAST:1},fallback:{FAST:null}})
const macros=`#pragma once
#include "../ledger/data.h"
#include "../inventory/api.h"
#define JOIN2(A,B) A##B
#define JOIN(A,B) JOIN2(A,B)
#define SET(T,K,V) do { (T)[K]=(V); } while(0)
#define ZERO(S) SET(JOIN(St,ock),S,0)
#define GO(S,Q) JOIN(Res,erve)(S,Q)
#define DEC(S) Stock[S]--
#define TWIN(S) do { DEC(S); DEC(S); } while(0)
`
const code=`#include "actions.h"
#line 375 "some-other-file.c"
int Checkout(int sku, int qty) {
#if FAST
    /* 🍵 */ ZERO(sku);
#endif
    return GO(sku,qty);
}
`
function native(text=code,profile=analysis) {
  return {...base,analysis:profile,sources:{...base.sources,[header]:macros,[order]:text}}
}
test('preprocessing resolves physical spelling, paste, repeated expansion and redefinition without invented steps',()=>{
  const body=code.replace(/#if FAST[^]*?#endif/,[
    '  SET(Stock,sku,2);','  TWIN(sku);','#undef ZERO','#define ZERO(x) Stock[x] = 1','  ZERO(sku);'
  ].join('\n'))
  const facts=extract(native(body).sources)
  assert.deepEqual(facts.problems,[])
  const writes=facts.accesses.filter(a=>a.file===order)
  assert.deepEqual(writes.map(a=>[a.line,a.proof.detail,a.proof.origin.file,a.proof.origin.line,a.proof.occurrence]),[
    [4,'SET',header,6,undefined],[5,'TWIN',header,10,undefined],[5,'TWIN',header,10,2],[8,'ZERO',order,7,undefined]
  ])
  assert.deepEqual(writes[0].proof.spelling,{file:order,line:4,column:7,end:4})
  assert.equal(writes[1].proof.spelling.file,header)
  assert.equal(writes[1].proof.spelling.line,9)
  const call=facts.calls.find(c=>c.file===order)
  assert.equal(call.to,api+'#Reserve')
  assert.equal(call.proof.detail,'GO')
  assert.equal(call.proof.origin.file,header)
  assert.equal(call.proof.spelling,undefined)
})
test('a macro calling an open callback reports both definition and field, without inventing a target',()=>{
  const m=compile({...base,sources:{...base.sources,
    [header]:'#pragma once\nstruct Box {int (*action)(int,int);};\n#define PAY(box,a,b) (box)->action(a,b)\n',
    [order]:'#include "actions.h"\n'+base.sources[order]+
      'int attempt(struct Box* box,int sku,int qty){ return PAY(box,sku,qty); }\n'
  }})
  assert.deepEqual(m.diagnostics.map(d=>[d.line,d.column,d.rule]),[[7,54,'UNRESOLVED']])
  const {proof}=m.diagnostics[0]
  assert.equal(proof.kind,'macro')
  assert.equal(proof.detail,'PAY')
  assert.deepEqual(proof.contract,{file:header,line:2,column:19,end:2,name:'action'})
  assert(!m.facts.calls.some(c=>c.from.endsWith('#attempt')))
  assert.deepEqual(sarif(m).runs[0].results[0].relatedLocations.map(r=>r.physicalLocation.region.startLine),[3,3,2])
  assert(route(m,'stock','Reserve',undefined,false).includes('callback '+header+':2'))
})
test('variant projections reject only the real failing path and expose skipped ranges in physical coordinates',()=>{
  const m=compile(native())
  assert.deepEqual(m.checks.map(c=>[c.id,c.findings]),[['default',0],['fallback',0],['fast',1]])
  assert.deepEqual(m.diagnostics.map(d=>[d.variant,d.rule,d.line,d.column]),[['fast','OWNER_WRITE',5,14]])
  assert.equal(m.diagnostics[0].proof.origin.line,7)
  assert(!m.facts.accesses.some(a=>a.file===order))
  assert.deepEqual(m.facts.skipped.filter(a=>a.file===order),[{file:order,line:4,column:1,end:6,unit:order}])
  const fast=selectVariant(m,'fast')
  assert.equal(fast.facts.accesses.find(a=>a.file===order).method,'=')
  assert.equal(verdict(fast).exit,1)
  assert.equal(verdict(m).exit,1)
  assert.throws(()=>selectVariant(m,'misspelled'),/Unknown/)
  assert.equal(routeData(m,'stock','Reserve').variant,'default')
  assert.match(route(fast,'stock','Reserve'),/fast/)
  assert.match(route(fast,'stock','Reserve'),/GO/)
  const nav=navigatorFor(m)
  const [d]=nav.findings().rows
  assert.equal(d.variant,'fast')
  assert.equal(nav.explain({id:d.id}).rows[0].proof.origin.file,header)
  assert.match(plain(m),/fast/)
  assert.match(summary(m),/fast/)
  const row=sarif(m).runs[0].results[0]
  assert.equal(row.properties.variant,'fast')
  assert.equal(row.relatedLocations[0].physicalLocation.region.startLine,7)
})
test('no phantom path can be assembled by combining calls and writes from incompatible configurations',()=>{
  const input=native(code.replace(/#if FAST[^]*?#endif/, ''))
  input.sources[api]=`#include "api.h"
#include "../ledger/data.h"
int Reserve(int s,int q){
#if FAST
  return Hold(s,q);
#else
  return 0;
#endif
}
int Hold(int s,int q){
#if !FAST
  Stock[s]-=q;
#endif
  return 1;
}
`
  const m=compile(input)
  for(const item of m.checks) {
    const view=selectVariant(m,item.id)
    assert.equal(view.entities[0].paths[0],null)
    assert.equal(routeData(view,'stock','Reserve').pathKnown,false)
  }
  const before=review({...input,sources:{...input.sources,[api]:base.sources[api]}},input)
  assert.deepEqual(before.diagnostics.map(d=>[d.variant,d.rule]),m.checks.map(c=>[c.id,'LOST_WRITE_PATH']))
})
test('PR judgments pin the complete base matrix. Removing a failing build or relaxing ownership never erases debt',()=>{
  const bad=native(),good=native(code.replace('ZERO(sku);','(void)0;'))
  for(const proposal of [{analysis:undefined},{analysis:config({fast:{FAST:0}})},{
    policy:defaultPolicy.replace('    "orders": "src/orders",\n','').replace('"inventory": "src/inventory"','"inventory": ["src/inventory","src/orders"]')
  }]) {
    const v=review(bad,{...bad,...proposal})
    assert.equal(verdict(v).exit,1)
    assert(v.pr.policy.requiresApproval)
    assert.deepEqual(v.pr.policy.candidate,[])
    assert.deepEqual(v.pr.retained.map(r=>r.variant),['fast'])
    assert.deepEqual(v.pr.fixed,[])
    assert.equal(verdict(review(good,{...good,...proposal})).exit,3)
  }
  const cached=review(good,bad)
  assert.equal(json(cached),json(review(good,bad,{incremental:false})))
  assert.deepEqual(cached.pr.added.map(d=>d.variant),['fast'])
  const repaired=review(bad,good)
  assert.equal(verdict(repaired).exit,0)
  assert.deepEqual(repaired.pr.fixed.map(d=>d.variant),['fast'])
  const introduced=review({...bad,analysis:undefined},bad)
  assert.equal(verdict(introduced).exit,1)
  assert.deepEqual(introduced.pr.policy.candidate.map(d=>d.variant),['fast'])
})
test('macro origins and inactive ranges follow physical layout; no project can inject a build command',()=>{
  const sources=Object.fromEntries(Object.entries(native().sources).map(([f,v])=>[f.replace('src/','lib/'),v]))
  const g=extract(sources,analysis,['lib'])
  const c=g.calls.find(c=>c.file.endsWith('checkout.c'))
  assert.equal(c.proof.origin.file,'lib/orders/actions.h')
  assert.equal(g.skipped[0].unit,'lib/orders/checkout.c')
  for(const variants of [{},[],{fast:{}},{'bad name':{FAST:0}},{default:{FAST:0}},{x:{__FILE__:1}},
    {a:{X:'-fplugin'}},{b:{FLAG:1.5}},Object.fromEntries(Array.from({length:8},(_,i)=>['x'+i,{A:i}]))])
    assert.throws(()=>analysisOptions(config(variants)),/invalid/)
})
test('macro linkage uses the nearest linkage literal, including pasted identifiers, never an unrelated string',()=>{
  const graph=extract({
    'src/abi.hpp':'#define ABI extern "C"\n#define ABI2 ABI\n#define CAT(X,Y) X##Y\n',
    'src/a.cpp':`#include "abi.hpp"
ABI2 int CAT(Res,erve)(int i){return i;}
extern "C++" { int x=0; const char *z="C"; }
extern "C" {extern "C++" { int nested=2; }}
`,
    'src/b.c':'extern int Reserve(int); extern int x,nested;\nint Go(void){x++; nested++; return Reserve(3);}'
  })
  assert.deepEqual(graph.calls.map(c=>c.to),['src/a.cpp#Reserve'])
  assert.deepEqual(graph.problems.map(p=>p.message),['Unresolved C ABI x','Unresolved C ABI nested'])
})
test('suppressed time warnings cannot reintroduce wall-clock time into a deterministic build',()=>{
  const g=extract({'src/a.cpp':`#pragma clang diagnostic ignored "-Wdate-time"
#define TIME __TIME__
static_assert(TIME[7]=='0' && TIME[1]=='0' && __DATE__[9]=='7',TIME);
`})
  assert.deepEqual(g.problems,[])
})
test('real C++ virtual calls require a proven receiver or final override, explicit qualification stays static',()=>{
  const file='src/u.cpp'
  const g=extract({[file]:`struct Base{virtual void run(){}};
struct Derived:Base{void run()override{}};
struct F final:Derived{};
struct G:Base{void run() final {}};
void client(Base& u,Derived d,F* f,G& g){
  Derived v;
  Base& b=v; Base* const p=&d;
  b.run();
  u.run();
  f->run();
  d.run();
  p->run();
  Derived{}.run();
  g.run();
  u.Base::run();
}
`})
  assert.deepEqual(g.problems.map(p=>p.line),[9])
  assert.match(g.problems[0].message,/virtual dispatch/)
  const line=c=>g.symbols.find(s=>s.id===c.to)?.line
  assert.deepEqual(g.calls.map(c=>[c.line,line(c)]),[[8,2],[10,2],[11,2],[12,2],[13,2],[14,4],[15,1]])
  assert(g.calls.slice(0,-1).every(c=>c.proof.kind==='dispatch'))
  assert.equal(g.calls.at(-1).resolution,undefined)
})
test('construction and destruction have a bounded virtual dispatch phase, escaped lambdas do not',()=>{
  const g=extract({'src/lifetime.cpp':`struct Base {
  virtual void sync(){}
  Base(Base& other) {
    sync(); this->sync();
    other.sync();
    auto later = [this]{ sync(); };
  }
  virtual ~Base() { this->sync(); sync(); }
  void normal() { sync(); }
};
struct Sub:Base{void sync()override{}};
`})
  assert.deepEqual(g.calls.map(c=>[c.line,c.proof?.detail]),[4,4,8,8].map(i=>[i,'Base::sync']))
  assert.deepEqual(g.problems.map(p=>p.line),[5,6,9])
})

for(const ext of ['c','cpp'])test(ext+' immutable callback selection uses Clang fields and literal indices, preserving residual escapes',()=>{
  const file='src/callback.'+ext
  const source=`int inc(int i){return i+1;}
int dec(int i){return i-1;}
struct Handler { int code; int (*action)(int); };
static const struct Handler table[]={{0,inc},{1,&dec}};
static int (*const funcs[])(int)={inc,dec};
#define SLOT 1
int run(int i){return table[SLOT].action(i)+funcs[0](i);}
`
  const good=extract({[file]:source})
  assert.deepEqual(good.problems,[])
  assert.deepEqual(good.calls.map(c=>[c.proof.detail,c.to,c.proof.origin.line]),
    [['table[1].action',file+'#dec',4],['funcs[0]',file+'#inc',5]])
  assert.deepEqual(good.references.map(r=>r.to),[file+'#inc',file+'#dec'])
  const unresolved=extract({[file]:source+'int use(int i){return table[i].action(i);}\n'})
  assert.equal(unresolved.calls.length,2)
  assert.equal(unresolved.problems.length,1)
  assert.equal(unresolved.problems[0].proof.origin.line,3)
  assert.deepEqual(unresolved.problems[0].proof.candidates.map(c=>[c.name,c.line]),[['inc',1],['dec',2]])
  assert.equal(unresolved.references.filter(r=>r.container==='table').length,2)
  const expr=source.replace('#define SLOT 1','enum { SHIFT=2 };\n#define SLOT ((1 << SHIFT) - 3)')
  const nested=extract({[file]:expr})
  assert.deepEqual(nested.problems,[])
  assert.equal(nested.calls[0].to,file+'#dec')
  const pointers=extract({[file]:source.replace('funcs[0](i)','funcs[i](i)')})
  assert.deepEqual(pointers.problems[0].proof.candidates.map(c=>c.name),['inc','dec'])
  assert.equal(pointers.calls.length,1)
  if(ext==='c') {
    const reversed=extract({[file]:source.replace('{0,inc},{1,&dec}','[1]={0,inc},[0]={1,&dec}')})
    assert.deepEqual(reversed.problems,[])
    assert.equal(reversed.calls[0].to,file+'#inc')
  }
  for(const bad of [
    source.replace('const struct Handler','struct Handler'),
    source.replace('table[SLOT]','table[i]'),
    source.replace('table[SLOT]','table[(i, 1)]'),
    source.replace('table[SLOT]','table[9]'),
    ...(ext==='cpp'?[source.replace('int (*action)','mutable int (*action)')]:
        [source.replace('{0,inc},{1,&dec}','[1]={0,inc},[1]={1,&dec}')])
  ]) {
    const g=extract({[file]:bad})
    assert(g.problems.length,bad)
    assert(!g.calls.some(c=>c.proof?.detail?.startsWith('table')),bad)
  }
})

test('C array and field designators use the actual enum and field, including macro-generated designators',()=>{
  const file='src/slots.c'
  const body=`int inc(int n){return n+1;}
int dec(int n){return n-1;}
struct Ops { int (*second)(int); int (*first)(int); };
enum op { READ, WRITE };
#define SLOT(K) [K]
#define FIELD(M) .M
static const struct Ops table[]={
    SLOT(WRITE)={FIELD(first)=inc,FIELD(second)=dec},
    SLOT(READ)={FIELD(second)=inc,FIELD(first)=dec}
};
static int (*const ops[2])(int)={[WRITE]=dec,[READ]=inc};
int run(int v){ return table[WRITE].second(v)+table[READ].second(v)+ops[READ](v); }
`
  const scan=text=>extract({[file]:text})
  const graph=scan(body)
  assert.deepEqual(graph.problems,[])
  assert.deepEqual(graph.calls.map(c=>[c.proof.detail,c.to]),[
    ['table[1].second',file+'#dec'],['table[0].second',file+'#inc'],['ops[0]',file+'#inc']])
  const indirect=scan(body.replace('table[WRITE]','table[v]'))
  assert.deepEqual(indirect.problems[0].proof.candidates.map(c=>c.name),['inc','dec'])
  for(const x of [
    body.replace('SLOT(WRITE)','SLOT(READ)'),
    body.replace('SLOT(READ)=',''),
    body.replace('FIELD(first)=inc','FIELD(second)=inc'),
    body.replace('FIELD(first)=inc,',''),
    body.replace('FIELD(second)=dec','dec'),
    body.replace('SLOT(WRITE)','[0 ... 2]')
  ]) {
    const g=scan(x)
    assert(g.problems.length,x)
    assert(!g.calls.some(c=>c.proof?.detail?.startsWith('table[1]')),x)
  }
})
test('C++20 named aggregate initializers bind to the selected callback only',()=>{
  const file='src/data.cpp'
  const g=extract({[file]:`int inc(int v){return v+1;}
int dec(int v){return v-1;}
struct Op { int (*read)(int); int (*write)(int); };
static const Op ops={.read=&inc,.write=&dec};
int run(int v){return ops.write(v);}`},json({clang:{cpp:'c++20'}}))
  assert.deepEqual(g.problems,[])
  assert.deepEqual(g.calls.map(c=>[c.proof.detail,c.to]),[['ops.write',file+'#dec']])
})

test('dynamic C callbacks link to unique later definitions, never through type or identity conflicts',()=>{
  const lib='src/z.c',use='src/a.c'
  const sources={
    [use]:`#include "decl.h"
static int (*const ops[2])(int)={[1]=Hold,[0]=Reserve};
int execute(int slot){ return ops[slot](0); }`,
    'src/decl.h':'int Hold(int x);\nint Reserve(int x);\n',
    [lib]:'int Reserve(int x){return x;}\nint Hold(int x){return x;}\n'
  }
  const g=extract(sources)
  const table=r=>r.problems.find(p=>p.message.includes('indirect table'))
  assert.deepEqual(table(g).proof.candidates.map(c=>[c.name,c.file,c.line]),
    [['Reserve',lib,1],['Hold',lib,2]])
  assert.equal(g.calls.length,0)
  for(const changed of [{[lib]:sources[lib].replace('Hold(int','Hold(long')},{'src/w.c':'int Hold(int x){return x;}'}]) {
    const broken=extract({...sources,...changed})
    assert(!table(broken).proof?.candidates)
    assert(broken.problems.length>1)
    assert.equal(broken.calls.length,0)
  }
})

for(const ext of ['c','cpp'])test(ext+' explicit dereference retains callback declaration, choice and macro evidence',()=>{
  const file='src/dispatch.'+ext
  const src=`int grant(int i) { return i+1; }
int debit(int i) { return i-1; }
struct Hooks { int (*apply)(int); };
static const struct Hooks options[]={{grant},{debit},{grant}};
#define RUN(t,k) (*((t)->apply))(k)
int tick(const struct Hooks *h, int k) { return RUN(h,k); }
int direct(int k){return (*(options[1].apply))(k);}
int choose(int n, int k){return (*(options[n].apply))(k);}
int wrapped(int (*run)(int), int k){return (*run)(k);}
`
  const g=extract({[file]:src})
  assert.deepEqual(g.calls.map(c=>[c.line,c.to]),[[7,file+'#debit']])
  assert.deepEqual(g.problems.map(d=>d.line),[6,8,9])
  const [wrapper,choice,parameter]=g.problems
  assert.equal(wrapper.proof.origin.line,5)
  assert.deepEqual([wrapper.proof.contract.name,wrapper.proof.contract.line],['apply',3])
  assert.equal(choice.proof.origin.line,3)
  assert.deepEqual(choice.proof.candidates.map(c=>[c.name,c.line]),[['grant',1],['debit',2]])
  assert.equal(parameter.proof.origin.line,9)
  const mutable=extract({[file]:src.replace('static const','static')})
  assert.equal(mutable.calls.length,0)
  assert(!mutable.problems.some(p=>p.proof?.candidates))
})

test('conditional C++ calls keep the exact override, sliced base or complete candidate list through pasted macro tokens',()=>{
  const input=snapshot(path.join(root,'examples/polyglot/cpp'))
  const caller='src/orders/checkout.cpp'
  for(const name of virtualKinds){
    const m=compile({...input,sources:{...input.sources,...cppVirtual(name)}})
    const edges=m.facts.calls.filter(c=>c.from===caller+'#Checkout')
    const split=name==='split'||name==='pointers'
    const site=split?m.diagnostics[0]:edges[0]
    assert.equal(site.file,caller)
    assert.equal(site.line,12)
    assert.deepEqual([site.proof.detail,site.proof.origin.line,site.proof.spelling.line],['CHECK',7,6])
    if(split){
      assert.deepEqual(m.diagnostics.map(d=>d.rule),['UNRESOLVED'])
      assert.equal(edges.length,0)
      assert.equal(site.proof.contract.name,'debit')
      const where=site.proof.candidates.map(c=>[c.name,c.line,c.surface])
      assert.deepEqual(where,[['Port::debit',4,'private'],['Guard::debit',3,undefined]])
      const nav=navigatorFor(m).explain({id:site.id}).rows[0]
      assert.deepEqual(nav.proof.candidates,site.proof.candidates)
    }else{
      assert.deepEqual(m.diagnostics.map(d=>d.rule),name==='sliced'?['PRIVATE_ENTRY']:[])
      assert.equal(edges.length,1)
      assert.equal(site.resolution,'virtual-exact')
      assert.equal(site.to,name==='sliced'?'src/inventory/port.hpp#debit':caller+'#debit')
    }
  }
})

test('a macro-selected C++ virtual call is independently evaluated under each trusted binary configuration',()=>{
  const base=snapshot(path.join(root,'examples/polyglot/cpp'))
  const matrix={defines:{GUARD:1},variants:{legacy:{GUARD:0}}}
  const input={...base,sources:{...base.sources,...cppVirtual('configured')},analysis:json({clang:matrix})}
  const m=compile(input)
  assert.deepEqual(m.diagnostics.map(d=>[d.variant,d.rule,d.line]),[['legacy','PRIVATE_ENTRY',12]])
  const to=variant=>selectVariant(m,variant).facts.calls.find(c=>c.from.endsWith('#Checkout')).to
  assert.equal(to('default'),'src/orders/checkout.cpp#debit')
  assert.equal(to('legacy'),'src/inventory/port.hpp#debit')
  const change=review(input,{...input,analysis:json({clang:{defines:{GUARD:1}}})})
  assert.equal(verdict(change).exit,1)
  assert.equal(change.pr.policy.requiresApproval,true)
  assert.deepEqual(change.pr.retained.map(r=>r.variant),['legacy'])
  assert.deepEqual(change.pr.policy.candidate,[])
})

test('open, mutable, cast, excessive or side-effecting C++ receivers cannot yield partial target proofs',()=>{
  const file='src/u.cpp'
  const g=extract({[file]:`struct Port{virtual int run()=0;};
struct First:Port{int run()override {return 1;}};
struct Next:Port{int run()override {return 2;}};
bool side(){return false;}
void checkout(bool flag, Port& other) {
  First a; Next b; Port& x=a; Port& y=b;
  (flag ? x : other).run();
  (flag ? (flag ? x:y) : other).run();
  Port* p=&x; p->run();
  (flag?reinterpret_cast<Port&>(a):x).run();
  ((side(),true)?x:y).run();
  (false?x:y).run();
  (true?x:y).run();
  (${'flag?x:'.repeat(16)}y).run();
}`})
  assert.deepEqual(g.problems.map(p=>p.line),[7,8,9,10,11,14])
  const choices=g.problems.filter(p=>p.proof?.candidates)
  assert.deepEqual(choices.map(p=>p.line),[11])
  assert.deepEqual(choices[0].proof.candidates.map(c=>c.name),['First::run','Next::run'])
  assert.deepEqual(g.calls.map(c=>[c.line,c.proof?.detail??c.to]),
    [[11,file+'#side'],[12,'Next::run'],[13,'First::run']])
})

test('virtual candidates are resolved across translation units and dropped on conflicting physical declarations',()=>{
  const header='src/port.hpp',api='src/impl.cpp'
  const sources={
    [header]:`struct Port{virtual int f()=0;};
struct A:Port{int f()override;};
struct B:Port{int f()override;};`,
    [api]:'#include "port.hpp"\nint A::f(){return 1;}\nint B::f(){return 2;}',
    'src/use.cpp':'#include "port.hpp"\nint run(bool ok){A a;B b; Port& x=a;Port& y=b;return (ok?x:y).f();}'
  }
  const uncertain=g=>g.problems.find(p=>p.message.includes('virtual dispatch'))
  const g=extract(sources)
  assert.deepEqual(uncertain(g).proof.candidates.map(c=>[c.name,c.file,c.line]),[['A::f',api,2],['B::f',api,3]])
  assert.equal(g.calls.length,0)
  const conflict=extract({...sources,'src/other.cpp':'#include "port.hpp"\nint B::f(){return 4;}'})
  assert(!uncertain(conflict).proof?.candidates)
  assert(conflict.problems.some(p=>p.message.includes('Duplicate definition')))
  const pasted=extract({'src/merged.cpp':`struct Base {virtual int f(){return 2;}};
#define BOTH(N,M) struct N:Base{int f()override{return 0;}}; struct M:Base{int f()override{return 1;}};
BOTH(A,B)
int verify(int k){A a; B b; Base c; Base& x=a; Base& y=b; return (k==0?x:k==1?y:c).f();}`})
  assert(!uncertain(pasted).proof?.candidates)
  assert(!pasted.calls.length)
})
