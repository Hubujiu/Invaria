// Re-open the original 223 locations without importing or running Saleor.
import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { invoke } from '../src/tools.mjs'
import sample from '../test/saleor/may-write-sites.json' with {type:'json'}

const {values: {root}} = parseArgs({options:{root:{type:'string'}}})
assert(root, 'Pass --root with a local Saleor checkout')
const scope = {src:'saleor', ref:sample.saleor, include:'**/*.py', exclude:'**/{test,tests,migrations}/**'}
const {snapshot, total, bytes} = invoke('files',scope,root)
assert.deepEqual([total, bytes, sample.sites.length], [1145, 7281277, 223])
const compact = text => text.replace(/\s+/g,'')
let calls = 0
for (let start = 0; start < sample.sites.length; start += 20) {
  const batch = sample.sites.slice(start,start+20)
  const ranges = batch.map(({site:{file,line,end}})=>file+':'+line+'-'+end)
  const {items} = invoke('context',{...scope,snapshot,ranges},root)
  calls++
  assert.deepEqual(items.map(item=>item.cite), ranges)
  items.forEach(({source,cite},i)=>assert.ok(compact(source).includes(compact(batch[i].expression)),cite))
}
console.log(JSON.stringify({revision:sample.saleor, snapshot, files:total, bytes, contextCalls:calls,
  matchedExpressions:sample.sites.length, semantics:'unchecked'},null,2))
