// The gate consumes only these source strings. The trusted runtime driver
// independently tests a positive order followed by a negative correction.
import { client, worker, lifetimeFixture } from './lifetime-cases.mjs'
import { json } from '../snapshot.mjs'

const reserve='return inventory::Reserve(sku,qty);'
const write='Worker x{sku,qty}; return true;'
const task=`[&]{ ${write} }`
const local=`auto act=${task}; `
const typed=`auto run=[&](auto q){
        if constexpr(sizeof(q)==sizeof(int)) return inventory::Reserve(sku,q);
        else { Worker x{sku,static_cast<int>(q)}; return true; }
    }; `
const tag='struct Tag { using Guard=Worker; };'
const dependent='[&](auto tag){ typename decltype(tag)::Guard x{sku,qty}; return true; }'
const schedule=`auto act=${dependent}; `
const jobs='Tag jobs[1]; std::for_each(jobs,jobs+1,'
const transfer=(library,body)=>({extra:`#include <${library}>\n${tag}`,body})
const conditional=`if constexpr (const bool enabled=BYPASS; enabled) { ${write} } ${reserve}`

const programs={
  lambdaPublic:{body:`return [=]{ ${reserve} }();`},
  lambdaPrivate:{body:`return ${task}();`},
  lambdaCopy:{body:local+'auto copy=act; return copy();'},
  lambdaReference:{body:local+'const auto& run=act; return run();'},
  lambdaMutable:{body:'return [n=qty,sku]() mutable { Worker x{sku,n}; return true; }();'},
  lambdaDormant:{body:local+'(void)act; '+reserve},
  lambdaSize:{body:local+'(void)sizeof(act()); '+reserve},
  lambdaCapture:{body:'auto f=[w=Worker{sku,qty}]{(void)w;}; (void)f; return true;'},
  lambdaNested:{body:`return [&]{ return ${task}(); }();`},
  lambdaMacro:{extra:'#define APPLY(S,Q) [=]{ Worker x{S,Q}; return true; }()',body:'return APPLY(sku,qty);'},
  lambdaInt:{body:typed+'return run(qty);'},
  lambdaLong:{body:typed+'return run(static_cast<long>(qty));'},
  lambdaDependent:{extra:tag,body:schedule+'return act(Tag{});'},
  lambdaAlgorithm:transfer('algorithm',schedule+jobs+'act); return true;'),
  lambdaInlineAlgorithm:transfer('algorithm',jobs+dependent+'); return true;'),
  lambdaEmptyRange:transfer('algorithm',schedule+'Tag jobs[1]; std::for_each(jobs,jobs+0,act); '+reserve),
  lambdaUnknownRange:transfer('algorithm',schedule+
    'Tag jobs[1]; int count=qty?1:0; std::for_each(jobs,jobs+count,act); return true;'),
  lambdaPublicAlgorithm:transfer('algorithm','bool ok=false; '+jobs+
    '[&](Tag){ok=inventory::Reserve(sku,qty);}); return ok;'),
  lambdaErased:transfer('functional',schedule+'std::function<bool(Tag)> work=act; return work(Tag{});'),
  lambdaInlineErased:transfer('functional',`std::function<bool(Tag)> work=${dependent}; return work(Tag{});`),
  lambdaInvoke:transfer('functional',schedule+'return std::invoke(act,Tag{});'),
  lambdaApply:transfer('tuple',schedule+'return std::apply(act,std::make_tuple(Tag{}));'),
  lambdaPublicInvoke:transfer('functional','auto act=[&](int q){return inventory::Reserve(sku,q);}; return std::invoke(act,qty);'),
  lambdaPublicApply:transfer('tuple','auto act=[&](auto q){return inventory::Reserve(sku,q);}; return std::apply(act,std::make_tuple(qty));'),
  constexprInitOff:{flag:0,body:conditional},
  constexprInitOn:{flag:1,body:conditional},
  constexprSingle:{body:'if constexpr(false) return inventory::Hold(sku,qty); else '+reserve},
  constexprSetup:{body:'if constexpr (Worker{sku,qty}; false) {return false;} return true;'}
}

export const cases=Object.keys(programs)

export function fixture(id){
  const {input}=lifetimeFixture('localDestructor')
  const {body,extra='',flag}=programs[id]
  if(flag!==undefined)input.analysis=json({clang:{defines:{BYPASS:flag}}})
  input.sources[client]=`#include "../inventory/worker.hpp"
${extra}
bool Checkout(int sku,int qty){
    ${body}
}
`
  return {input,flag,client,worker}
}
