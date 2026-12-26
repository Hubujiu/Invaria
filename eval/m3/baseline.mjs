// Re-run main's own scorers in its isolated installation.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
const root=process.env.MAIN
assert.equal(JSON.parse(readFileSync(join(root,'package.json'))).version,'0.7.0')
const suite=name=>import(join(root,'compiler/eval/suites/'+name+'.mjs')).then(m=>m.cases)
const navigation=await suite('navigation-budget'), live=await suite('watch-mcp-live')
const cases={}
for (const name of ['route','triage','paging']) cases[name]=await navigation[name]()
const times=[]
for (let n=0;n<20;n++) {
  const row=await live['live-generation']()
  assert(row.actual.watch && row.actual.refresh && row.actual.cliMcp)
  times.push(row.metrics.saveToMcpMs)
}
const sorted=[...times].sort((a,b)=>a-b)
console.log(JSON.stringify({cases,times,p50:sorted[9],p95:sorted[18],max:sorted[19]},null,2))
