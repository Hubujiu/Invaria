// Only these fixed programs are compiled by lifetime-runtime.mjs. The
// gate and evaluation runner inspect exactly the same source bytes as data.
import path from 'node:path'
import { root } from './fixture.mjs'
import { snapshot, json } from '../snapshot.mjs'

export const client='src/orders/checkout.cpp'
export const worker='src/inventory/worker.hpp'
const api='src/inventory/api.cpp'
const direct='return inventory::Reserve(sku,qty);'
const ctor=`struct Worker {
    Worker(int sku,int qty) { commit(sku,qty); }
    virtual void commit(int sku,int qty){ inventory::Hold(sku,qty); }
};`
const guard=`struct Worker {
    bool ok;
    Worker(int sku,int qty):ok(inventory::Hold(sku,qty)) {}
};`
const dtor=`struct Worker {
    int sku,qty;
    ~Worker(){ inventory::Hold(sku,qty); }
};`
const defaults='struct Worker { bool ok=inventory::Hold(0,-2); };'
const polymorphic=`struct Worker { int sku,qty; virtual ~Worker()=default; };
struct Writer:Worker {
    ~Writer() override { inventory::Hold(sku,qty); }
};`
const cleanup=qualifier=>`Worker* ${qualifier}p=new Writer; p->sku=sku; p->qty=qty; delete p; return true;`
const macros=`#define PASTE(F,G,...) F##G(__VA_ARGS__)
#define APPLY(...) PASTE(Wor,ker,__VA_ARGS__)`
const branch=`#if BYPASS
    APPLY(sku,qty);
    return true;
#else
    ${direct}
#endif`
const conditional={header:ctor,extra:macros,body:branch}

const fixtures={
  ownerConstructor:{header:guard,replace:'Worker(sku,qty).ok'},
  ownerDestructor:{header:dtor,replace:'(Worker{sku,qty},true)'},
  constructorPhase:{header:ctor,extra:`struct Child:Worker {
    Child(int sku,int qty):Worker(sku,qty){}
    void commit(int sku,int qty) override { inventory::Reserve(sku,qty); }
};`,body:'Child x(sku,qty); return true;'},
  privateConstructor:{header:ctor,body:'Worker x(sku,qty); return true;'},
  outOfLine:{header:'struct Worker { Worker(int sku,int qty); };',
    definition:'Worker::Worker(int sku,int qty) { inventory::Hold(sku,qty); }',
    body:'Worker x(sku,qty); return true;'},
  overload:{header:`struct Worker {
    Worker(int sku,int qty){ inventory::Hold(sku,qty); }
    Worker(long sku,int qty){ inventory::Reserve(sku,qty); }
};`,body:'Worker x(sku,qty); return true;'},
  convertingConstructor:{header:'struct Worker { Worker(int qty){ inventory::Hold(0,qty); } };',
    extra:'bool send(Worker){ return true; }',body:'return send(qty);'},
  templateConstructor:{header:'template<unsigned I> struct Worker { Worker(int sku,int qty){ inventory::Hold(sku,qty); } };',
    body:'Worker<1> x(sku,qty); return true;'},
  templateDestructor:{header:'template<unsigned I> '+dtor,body:'Worker<1> x{sku,qty}; return true;'},
  macroGuard:{...conditional,flag:0},
  macroBypass:{...conditional,flag:1},
  localDestructor:{header:dtor,body:'Worker x{sku,qty}; return true;'},
  temporaryDestructor:{header:dtor,body:'Worker{sku,qty}; return true;'},
  extendedTemporary:{header:dtor,body:'const Worker& x=Worker{sku,qty}; return x.sku==sku;'},
  deleteObject:{header:dtor,body:'auto* p=new Worker{sku,qty}; delete p; return true;'},
  deleteVirtual:{header:polymorphic.replace('=default','{}'),body:cleanup('')},
  deleteDefaulted:{header:polymorphic,body:cleanup('')},
  deleteKnown:{header:polymorphic,body:cleanup('const ')},
  placementStorage:{header:dtor,extra:'#include <new>',
    body:'alignas(Worker) unsigned char bytes[sizeof(Worker)]; new(bytes) Worker{sku,qty}; '+direct},
  unevaluated:{header:ctor,body:'(void)sizeof(Worker(sku,qty)); (void)noexcept(Worker(sku,qty)); '+direct},
  defaultMember:{header:defaults,body:'Worker x; return x.ok;'},
  omittedMember:{header:defaults,body:'Worker x{}; return x.ok;'},
  explicitMember:{header:defaults,body:'Worker x{true}; return x.ok && inventory::Reserve(sku,qty);'},
  implicitBase:{header:'struct Worker { Worker(){ inventory::Hold(0,-2); } };',
    extra:'struct Child: Worker {};',body:'Child x; return true;'},
  nestedCleanup:{header:dtor,extra:'struct Job { Worker worker; };',body:'Job x{{sku,qty}}; return true;'}
}

export const cases=Object.keys(fixtures)

export function lifetimeFixture(id){
  const base=snapshot(path.join(root,'examples/polyglot/cpp'))
  const {header,extra='',body=direct,replace,definition,flag}=fixtures[id]
  const sources={...base.sources,[worker]:`#pragma once
#include "api.hpp"
${header}
`,[client]:`#include "../inventory/worker.hpp"
${extra}
bool Checkout(int sku,int qty){
    ${body}
}
`}
  if(replace)sources[api]='#include "worker.hpp"\n'+sources[api].replace('&& Hold(sku, qty)','&& '+replace)
  if(definition)sources['src/inventory/worker.cpp']='#include "worker.hpp"\n'+definition+'\n'
  return {input:{...base,sources,...(flag===undefined?{}:{analysis:json({clang:{defines:{BYPASS:flag}}})})},flag}
}
