import { json } from '../snapshot.mjs'
import { fixture } from './boundary-cases.mjs'

export function switchBuild(edit) {
  const f=fixture('native'), analysis=f.relaxation['invaria.analysis.json']
  const options=JSON.parse(analysis)
  options.clang.defines.FAST=1
  const before={...f.input,analysis,sources:{...f.input.sources,...edit(f)}}
  return [before,{...before,analysis:json(options)}]
}

function movedWrite() {
  return switchBuild(f=>({[f.file]:f.bad.replace('#else\n','#else\n    DEBIT(sku, 2);\n')}))
}

function lostPath() {
  const hold='src/inventory/hold.c'
  return switchBuild(f=>({[hold]:f.input.sources[hold].replace('    DEBIT(sku, qty);',
    '#if !FAST\n    DEBIT(sku, qty);\n#endif')}))
}

// The catalog exports a callback table to an external consumer. Only the
// fast binary exposes the owner's private quantity lookup. The proposed
// policy opens it without changing either binary.
export function privateReference() {
  const {input}=fixture('native')
  const policy=JSON.parse(input.policy), hold='src/inventory/hold.c'
  policy.entities.stock.public.push('Quote')
  const sources={...input.sources,[hold]:input.sources[hold]+`
int Inspect(int sku, int qty) { return qty > 0 ? Stock[sku] : 0; }
int Quote(int sku, int qty) { return Inspect(sku, qty) >= qty; }
`,'src/catalog/table.c':`typedef struct { int (*lookup)(int, int); } Entry;
int Quote(int, int);
int Inspect(int, int);
static const Entry table[] = {
#if FAST
    {Inspect},
#else
    {Quote},
#endif
};
const Entry *Catalog(void) { return table; }
`}
  const before={...input,sources,policy:json(policy)}
  policy.entities.stock.public.push('Inspect')
  return [before,{...before,policy:json(policy)}]
}

export const buildChanges={'moved-write':movedWrite,'lost-build-path':lostPath,'private-reference':privateReference}
