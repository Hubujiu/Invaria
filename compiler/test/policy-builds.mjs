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

export const buildChanges={'moved-write':movedWrite,'lost-build-path':lostPath}
