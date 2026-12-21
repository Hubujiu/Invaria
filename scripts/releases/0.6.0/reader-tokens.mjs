// Run with Node.js 24. Arguments are the unzipped reader and the full edition or tool checkout.
// The reader runs with no dependencies. Only this measurement script uses gpt-tokenizer.
import fs from 'node:fs'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'

assert.equal(process.argv.length,4,'Usage: node reader-tokens.mjs UNPACKED_READER TOOL_ROOT')
const [reader,full] = process.argv.slice(2).map(v=>path.resolve(v))
const require = createRequire(path.join(full,'package.json'))
const {encode}=require('gpt-tokenizer/encoding/o200k_base')
const digest = b=>createHash('sha256').update(b).digest('hex')
const n = text=>encode(text).length
const read = (...parts)=>fs.readFileSync(path.join(...parts),'utf8')
const version=JSON.parse(read(full,'node_modules/gpt-tokenizer/package.json')).version
assert.equal(version,'3.4.0')
assert(!fs.existsSync(path.join(reader,'node_modules')))
const input=read(reader,'model.json'), model=JSON.parse(input)
const report=JSON.parse(read(full,'docs/gate/evidence/warehouse-report.json'))
assert.equal(report.results.find(x=>x.name==='good')['model.json'],digest(input))
const files=Object.entries(model.sources)
const all=n(files.map(([name,body])=>name+'\n'+body).join('\n'))
assert.equal(all,report.full.tokens)
assert.equal(files.length,report.full.files)

// Use only the search result to select an entry. Compare it with the task after discovery.
const tasks=[
  ['线上预留','stock'],['退货待检','quarantine'],['门店销售','shelf'],
  ['预留纸箱','boxes'],['预留批发商品','bulk'],['预留维修配件','parts'],
  ['预留饮品','drinks'],['预留应季商品','seasonal'],['预留服装','apparel'],
  ['预留礼品','gifts'],['预留图书','books'],['预留样品','samples'],['预留玩具','toys']
]
assert.deepEqual(tasks.map(([,key])=>key).sort(),Object.keys(report.routes).sort())

function call(args){
  // These arguments are simple shell words. The # in an entry is inside the word.
  for (const value of args) assert.match(value,/^[\p{L}\d._/-][\p{L}\d._/#-]*$/u)
  const tail=['cli.mjs',...args,'--model','model.json']
  const cmd='node '+tail.join(' ')+'\n'
  const run=spawnSync(process.execPath,tail,{encoding:'utf8',cwd:reader,timeout:20000})
  if(run.error)throw run.error
  assert.equal(run.status,0,cmd+run.stderr)
  assert.equal(run.stderr,'')
  return {cmd,stdout:run.stdout,exit:run.status,commandTokens:n(cmd),stdoutTokens:n(run.stdout)}
}

const tasksMeasured=tasks.map(([query,key])=>{
  const find=call(['find',query,'--limit','1'])
  const [hit]=JSON.parse(find.stdout).rows
  assert.equal(hit.reason,'documentation',query)
  const [route]=hit.routes
  const {entity,entry}=route
  assert.equal(entity,key)
  assert.equal(entry,hit.id)
  const follow=call(['route',entity,entry])
  assert.equal(follow.stdout,read(full,'docs','gate','evidence','warehouse-'+key+'.txt'))
  assert.equal(follow.stdoutTokens,report.routes[key].tokens)
  const excerpts=[...new Set([...follow.stdout.matchAll(/(src\/[\w/.-]+):\d+/g)].map(m=>m[1]))]
  assert.deepEqual(excerpts,report.routes[key].reads)
  const total=find.commandTokens+find.stdoutTokens+follow.commandTokens+follow.stdoutTokens
  return {entity,query,entry,excerpts,find,follow,total,savedPercent:+(100*(1-total/all)).toFixed(1)}
})
const costs=tasksMeasured.map(item=>item.total).sort((a,b)=>a-b)
const result={
  encoding:'o200k_base',tokenizer:version,node:process.version,
  readerManifestSHA256:digest(fs.readFileSync(path.join(reader,'SHA256SUMS'))),modelSHA256:digest(input),
  output:'Each command with a single final LF and its raw stdout are encoded separately. No terminal prompt, tool schema, prior discussion or analysis cost.',
  baseline:'All source paths and bodies in snapshot order, separated by LF. Repeated reads have no deduplication.',
  questions:'13 curated documentation phrases in the same warehouse. Expected entities are only used for validation. Each route uses the first actual search result.',
  scope:'One lookup and one route per independent task. Multiple tasks may be cheaper with a shared context.',
  files:files.length,sourceTokens:all,
  summary:{
    tasks:costs.length,minimum:costs[0],median:costs[Math.floor(costs.length/2)],
    maximum:costs.at(-1),sum:costs.reduce((a,b)=>a+b,0)
  },
  tasks:tasksMeasured
}
process.stdout.write(JSON.stringify(result,null,2)+'\n')
