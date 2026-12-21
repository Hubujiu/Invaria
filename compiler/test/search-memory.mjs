// Exercise only the reader. Building a compiler AST has a separate budget.
// The eval harness runs this program with a 96 MiB V8 old-space ceiling.
import assert from 'node:assert/strict'
import {navigatorFor} from '../query.mjs'
import {limits} from '../snapshot.mjs'

function reader(text) {
  const file='src/generated.data'
  return navigatorFor({schema:2,sources:{[file]:text},modules:[{id:'bulk',files:[file]}],entities:[],
    facts:{symbols:[],calls:[],accesses:[]},diagnostics:[]})
}
function dense() {
  const input='A_'.repeat((limits.file-4)/2)+'中Z'
  const bytes=Buffer.byteLength(input)
  assert.equal(bytes,limits.file)
  const found=reader(input).search({query:'_中z'})
  assert.equal(found.total,1)
  const [{column,source}]=found.rows
  assert.equal(column,limits.file-4)
  assert(source.startsWith('…')&&source.endsWith('A_中Z'))
  return {bytes,column}
}
function paging() {
  const nav=reader('A\n'.repeat(1_000_017))
  const start=nav.search({query:'a',offset:999_999,limit:5,includeSource:false})
  assert.equal(start.next,1_000_004)
  const last=nav.search({query:'a',offset:start.next,limit:30})
  assert.equal(last.rows.at(-1).line,1_000_017)
  assert.equal(last.total,1_000_017)
  assert.equal(last.rows.length,13)
  assert.equal(last.next,undefined)
  return {total:last.total,offset:last.offset,last:last.rows.at(-1).line}
}
console.log(JSON.stringify({dense:dense(),paging:paging()}))
