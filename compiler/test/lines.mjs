// Stress just the language-neutral fact validator and navigation, independent
// of parser-specific handling of generated source. Linux maxRSS is in KiB.
import assert from 'node:assert/strict'
import { createEngine } from '../facts.mjs'
import { hash, limits } from '../snapshot.mjs'
import { excerpt } from '../route.mjs'

const file='src/generated.data'
const last='Stock'
const body='\n'.repeat(limits.file-last.length)+last
const line=body.length-last.length+1
const sources={[file]:body}
const symbol={file,id:file+'#Stock',name:'Stock',kind:'state',line,column:1,end:line}
const engine=createEngine([{id:'line-test',extensions:['.data'],extract:input=>({
  engine:'fixture@1',files:Object.keys(input),exports:{[symbol.id]:symbol.id},
  symbols:[symbol],imports:[],calls:[],accesses:[],problems:[]
})}])
const model={sources,facts:engine(sources)}
assert.equal(excerpt(model,file,line),last)
assert.equal(excerpt(model,file,line-1,line),'\n'+last)
assert.throws(()=>excerpt(model,file,line+1),/out of range/)
console.log(JSON.stringify({
  node:process.version,bytes:Buffer.byteLength(body),lines:line,
  sourceSha256:hash(body),factsSha256:hash(JSON.stringify(model.facts)),
  maxRSSKiB:process.resourceUsage().maxRSS
}))
