// The lambda body is never called. A generated closure copy or move can
// nevertheless invoke a project-defined constructor on an owned capture.
import {client,worker,lifetimeFixture} from './lifetime-cases.mjs'

const copy='Worker(const Worker&){inventory::Hold(0,-2);}'
const move='Worker(Worker&&){inventory::Hold(0,-2);}'
const local='auto f=[item=Worker{}]{(void)item;}; '
const duplicate='auto g=f; (void)g; '
const transfer='auto g=static_cast<decltype(f)&&>(f); (void)g; '
const reserve='return inventory::Reserve(sku,qty);'
const safe=body=>({body:body+reserve})
const bypass=body=>({body:body+'return true;'})
const programs={
  lambdaObjectCopy:bypass(local+duplicate),
  lambdaObjectMove:bypass(local+transfer),
  lambdaMoveFallback:{...bypass(local+transfer),ops:copy},
  lambdaNestedCopy:bypass(local+'auto outer=[f]{(void)f;}; (void)outer; '),
  lambdaWrapperCopy:bypass('struct Job{Worker item;}; Job f; '+duplicate),
  lambdaArrayCopy:bypass('struct Job{Worker items[1];}; Job f; '+duplicate),
  lambdaCaptureCopy:bypass('Worker item; auto f=[item]{(void)item;}; (void)f; '),
  lambdaImplicitCopy:bypass('Worker item; auto f=[=]{(void)item;}; (void)f; '),
  lambdaInitCopy:bypass('Worker item; auto f=[w=item]{(void)w;}; (void)f; '),
  lambdaInitMove:bypass('Worker item; auto f=[w=static_cast<Worker&&>(item)]{(void)w;}; (void)f; '),
  lambdaInitCtor:{...bypass('auto f=[w=Worker{qty}](auto){(void)w;}; (void)f; '),
    ops:'Worker(int qty){inventory::Hold(0,qty);}'},
  lambdaMacroCtor:{...bypass('auto f=MAKE(qty); (void)f; '),
    extra:'#define MAKE(Q) [w=Worker{Q}]{(void)w;}',ops:'Worker(int n){inventory::Hold(0,n);}'},
  lambdaMacroCopy:{...bypass('Worker item; auto f=TAKE(item); (void)f; '),
    extra:'#define TAKE(X) [w=Worker{}, X]{(void)w; (void)X;}'},
  lambdaRefCopy:safe('Worker item; auto f=[&item]{(void)item;}; '+duplicate),
  lambdaInitRef:safe('Worker item; auto f=[&w=item]{(void)w;}; '+duplicate),
  lambdaPtrCopy:safe('Worker item; auto f=[p=&item]{(void)p;}; '+duplicate),
  lambdaScalarCopy:safe('auto f=[sku]{(void)sku;}; '+duplicate),
  lambdaNoCopy:safe(local+'(void)f; '),
  lambdaDiscardedCopy:safe(local+'if constexpr(false){'+duplicate+'} '),
  lambdaUnevaluatedCopy:safe(local+'(void)sizeof(decltype(f)(f)); '),
  lambdaDefaultCopy:{...safe(local+duplicate),ops:'Worker(const Worker&)=default; '+move},
  lambdaMoveOnly:{...safe(local+transfer),ops:'Worker(const Worker&)=delete; Worker(Worker&&)=default;'}
}

export const cases=Object.keys(programs)

export function fixture(id){
  const {input}=lifetimeFixture('localDestructor')
  const {body,extra='',ops=copy+' '+move}=programs[id]
  input.sources[worker]=`#pragma once
#include "api.hpp"
struct Worker {
    Worker()=default;
    ${ops}
};
`
  input.sources[client]=`#include "../inventory/worker.hpp"
${extra}
bool Checkout(int sku,int qty){
    ${body}
}
`
  return {input,flag:undefined,client,worker}
}
