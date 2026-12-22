import assert from 'node:assert/strict'
import { limits } from '../core/snapshot.mjs'
import { search } from '../model/navigation.mjs'

// The memory test covers the static reader, separately from AST construction.
function find(body,query,args={}) {
  return search({files:[{file:'src/generated.data'}]},{source:()=>body},{query,...args})
}
const dense = 'A_'.repeat((limits.file-4)/2)+'中Z'
assert.equal(Buffer.byteLength(dense),limits.file)
const result = find(dense,'_中z')
assert.equal(result.total,1)
assert.equal(result.items[0].column,limits.file-4)
assert(result.items[0].source.endsWith('A_中Z') && result.items[0].clipped)
const lines = 'A\n'.repeat(1_000_017)
const jump = find(lines,'a',{offset:999_999,limit:5,includeSource:false})
assert.equal(jump.nextOffset,1_000_004)
const last = find(lines,'a',{offset:jump.nextOffset,limit:30})
assert.equal(last.total,1_000_017)
assert.equal(last.items.length,13)
assert.equal(last.items.at(-1).line,last.total)
assert.equal(last.nextOffset,undefined)
console.log(JSON.stringify({bytes:limits.file,lines:last.total,at:result.items[0].column}))
