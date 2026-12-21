// Closed multi-build fixture. The compiler and offline evaluation never run
// this C++ probe. Its native execution is a separate trusted acceptance step.
import fs from 'node:fs'
import {fixture} from '../../test/boundary-cases.mjs'
import {json} from '../../snapshot.mjs'

export const test='invaria.tests/balance.cpp'
export const program=`#include <cstdio>
extern "C" int Reserve(int,int);
extern "C" int Stock[2];
int main() {
    int before=Stock[0];
    int accepted=Reserve(0,3);
    std::printf("%d %d %d\\n",before,accepted,Stock[0]);
}
`
export const hold='src/inventory/hold.c'
export const builds=['default','fast']
export function specimen(key,changed=false) {
  const {input}=fixture('native')
  const policy=JSON.parse(input.policy)
  policy.contracts={balance:{entity:'stock',entry:'Reserve',verify:{
    test,key,assertions:['accepted','quantity'],intent:'从十二件库存中预留三件，剩余九件。'}}}
  const sources={...input.sources}
  if(changed)sources[hold]=sources[hold].replace('    return 1;',`#if FAST
    DEBIT(sku, 1);
#endif
    return 1;`)
  return {...input,sources,policy:json(policy),tests:{[test]:program}}
}
export function trustedNative() {
  const archive=JSON.parse(fs.readFileSync(new URL('./native-receipts.json',import.meta.url)))
  return {...archive,build:(changed=false)=>({...specimen(archive.authority,changed),proofs:json(archive.proofs)})}
}
