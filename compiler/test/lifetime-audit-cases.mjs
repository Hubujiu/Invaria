// Fixed C++17 programs shared by the static records and the trusted runtime test.
import { client, worker, lifetimeFixture } from './lifetime-cases.mjs'
import { json } from '../snapshot.mjs'
export { client, worker }

const reserve='return inventory::Reserve(sku,qty);'
const set='w.sku=sku; w.qty=qty;'
const branch='if constexpr (BYPASS) { Worker x{sku,qty}; return true; } else { '+reserve+' }'
const standard=(header,body)=>({extra:'#include <'+header+'>',body})
const programs={
  arrayEmbedded:standard('array','std::array<Worker,1> x{{{sku,qty}}};'),
  arrayZero:standard('array','std::array<Worker,0> x{}; (void)x; '+reserve),
  arrayMacro:{extra:'#include <array>\n#define APPLY(V,S,Q) std::array<Worker,1> V{{{S,Q}}}',body:'APPLY(x,sku,qty);'},
  arrayDefault:{...standard('array','std::array<Worker,1> x{}; return x[0].ok;'),
    header:'struct Worker { bool ok=inventory::Hold(0,-2); };'},
  memberArray:{extra:'template<class T,unsigned N> struct Box { T items[N]; };',body:'Box<Worker,1> x{{{sku,qty}}};'},
  typeOnly:{extra:'template<class T> struct Box { typename T::Scalar value; };',scalar:true,
    body:'Box<Worker> x{}; (void)x; '+reserve},
  optionalSlot:standard('optional','std::optional<Worker> x(std::in_place); auto& w=*x; '+set),
  vectorEmplace:standard('vector','std::vector<Worker> x; auto& w=x.emplace_back(); '+set),
  tupleSlot:standard('tuple','std::tuple<Worker> x; auto& w=std::get<0>(x); '+set),
  uniqueOwner:standard('memory','std::unique_ptr<Worker> x(new Worker{sku,qty});'),
  sharedFactory:standard('memory','auto x=std::make_shared<Worker>(); auto& w=*x; '+set),
  customDeleter:{...standard('memory','std::unique_ptr<Worker,Release> x(new Worker{sku,qty});'),
    header:`struct Worker { int sku,qty; };
struct Release { void operator()(Worker* p){ inventory::Hold(p->sku,p->qty); delete p; } };`},
  emptyOwners:{extra:'#include <vector>\n#include <optional>\n#include <memory>',
    body:'std::vector<Worker> v(0); std::optional<Worker> x(std::nullopt); std::unique_ptr<Worker> p(nullptr); '+reserve},
  defaultArgument:{extra:'bool consume(Worker x={0,-2}){ return x.sku==0; }',body:'return consume();'},
  constexprOff:{flag:0,body:branch},
  constexprLive:{flag:1,body:branch},
  unevaluatedPrvalues:{extra:'#include <typeinfo>',header:'struct Worker { Worker(int i,int q){ inventory::Hold(i,q); } };',
    body:'(void)sizeof Worker(sku,qty); (void)typeid(Worker(sku,qty)); decltype(Worker(sku,qty))* x=nullptr; (void)x; '+reserve},
  contextOff:{active:0},
  contextOn:{active:1}
}
export const cases=Object.keys(programs)

export function fixture(id){
  const {input}=lifetimeFixture('localDestructor')
  const {header,scalar,body,extra='',active,flag}=programs[id]
  const {sources}=input
  if(active!==undefined){
    // Each unit gets a distinct internal object, even at the same physical
    // header and USR. Only one of the two destructors calls Reserve.
    const guard='src/orders/guard.hpp'
    delete sources[worker]
    sources[guard]=`#pragma once
#include "../inventory/api.hpp"
namespace {
struct Task { int sku,qty; ~Task(){
#if ACTIVE
    inventory::Reserve(sku,qty);
#endif
} };
}
`
    const unit=(name,on)=>`#define ACTIVE ${on}
#include "guard.hpp"
bool ${name}(int sku,int qty){Task x{sku,qty}; return ACTIVE && qty>0;}
`
    sources[client]=unit('Checkout',active)
    sources['src/orders/other.cpp']=unit('Other',1-active)
    return {input,flag,client,worker:guard}
  }
  if(header)sources[worker]='#pragma once\n#include "api.hpp"\n'+header+'\n'
  if(scalar)sources[worker]=sources[worker].replace('int sku,qty;', 'using Scalar=int; int sku,qty;')
  if(flag!==undefined)input.analysis=json({clang:{defines:{BYPASS:flag}}})
  sources[client]=`#include "../inventory/worker.hpp"
${extra}
bool Checkout(int sku,int qty){
    ${body}
    return true;
}
`
  return {input,flag,client,worker}
}
