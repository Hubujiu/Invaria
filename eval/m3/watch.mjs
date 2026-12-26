// Save → a separate process reads the changed source AND the new task revision.
// Keep visual notifications and first-start costs separate from visibility.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'

const cli = resolve(process.env.CANDIDATE ?? join(import.meta.dirname,'../../src/cli.mjs'))
const server = join(dirname(cli),'../integrations/mcp/server.mjs')
const dynamicSource="import * as inventory from '../inventory/api.ts'\nexport function Checkout(op:string) { return inventory[op]('a',1) }\n"

function open(program,args) {
  const child=spawn(process.execPath,[program,...args],{stdio:['pipe','pipe','inherit']})
  const iterator=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
  const exit=once(child,'exit')
  const kill=setTimeout(()=>child.kill('SIGKILL'),90000)
  async function next() {
    const {value,done}=await iterator.next()
    assert(!done,'Child process unexpectedly exited')
    return JSON.parse(value)
  }
  let id=0
  async function read(name,args={}) {
    const params={name:'invaria_'+name,arguments:args}
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params})+'\n')
    const r=await next()
    assert.equal(r.id,id)
    assert(!r.error && !r.result.isError,JSON.stringify(r))
    return r.result.structuredContent
  }
  async function close(terminate=false) {
    if (terminate) child.kill('SIGTERM')
    else child.stdin.end()
    const [code,signal]=await exit
    clearTimeout(kill)
    return {code,signal}
  }
  return {read,next,close}
}

export async function visibility(n=20,bullmq) {
  const file=bullmq?'src/classes/redis-queue-backend.ts':'src/orders/checkout.ts'
  const from=file+(bullmq?'#RedisQueueBackend.addJobs':'#Checkout')
  const to=bullmq?file+'#RedisQueueBackend.addJobToTransaction':'src/inventory/api.ts#Reserve'
  assert(Number.isInteger(n) && n>=1)
  const base=fs.mkdtempSync(join(tmpdir(),'invaria-visibility-'))
  const work=join(base,'repo'), source=join(work,file), policy=join(base,'policy')
  fs.cpSync(bullmq ?? join(import.meta.dirname,'../../examples/polyglot/typescript'),work,{recursive:true})
  const standard=fs.readFileSync(source,'utf8')
  fs.writeFileSync(policy,JSON.stringify({schema:4,questions:[{id:'invoke',predicate:'call',context:'checkout',
    question:'Does the selected implementation call the target?',from,to}]}),{mode:0o600})
  const scope=['--root',work,'--state',join(base,'state')]
  const watch=open(cli,['watch',...scope,'--policy',policy,'--interval','60'])
  const mcp=open(server,scope)
  const samples=[]
  let retries=0,currentFiles
  try {
    let current=await watch.next()
    assert.equal(current.event,'ready')
    currentFiles=current.files
    let task=(await mcp.read('queue',{view:current.view})).items[0].id
    for (let i=1;i<=n;i++) {
      const body=bullmq?'export const visibilityRevision='+i+'\n'+standard:(i%2?dynamicSource:standard)+'// revision '+i+'\n'
      const begin=performance.now()
      if (i%2===0) {
        fs.writeFileSync(join(base,'replacement'),body)
        fs.renameSync(join(base,'replacement'),source)
      } else fs.writeFileSync(source,body)
      let row
      do {
        row=await watch.next()
        if (row.event==='retry') retries++
      } while (row.event==='retry')
      const noticed=performance.now()
      const changed=await mcp.read('read',{file,view:row.view})
      const queue=await mcp.read('queue',{view:row.view})
      const end=performance.now()
      assert.equal(row.previous,current.view)
      assert.equal(row.g,current.g+1)
      assert.equal(row.parsed,1)
      if (bullmq) assert.equal(changed.source.split('\n')[0],body.split('\n')[0])
      else assert.equal(changed.source.trimEnd(),body.trimEnd())
      assert.equal(changed.g,row.g)
      assert.equal(queue.view,row.view)
      assert.notEqual(queue.items[0].id,task)
      task=queue.items[0].id
      samples.push({g:row.g,watchMs:+(noticed-begin).toFixed(2),saveToReaderMs:+(end-begin).toFixed(2)})
      current=row
    }
  } finally {
    const [listener,reader]=await Promise.all([watch.close(true),mcp.close()])
    fs.rmSync(base,{recursive:true,force:true})
    assert.equal(listener.code,0)
    assert.equal(reader.code,0)
  }
  const times=samples.map(s=>s.saveToReaderMs).sort((a,b)=>a-b)
  return {sample:bullmq?'bullmq':'polyglot/typescript',files:currentFiles,edits:n,retries,visible:samples.length,p50:times[Math.ceil(n*.5)-1],p95:times[Math.ceil(n*.95)-1],
    max:times.at(-1),over500:times.filter(t=>t>500).length,samples}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  console.log(JSON.stringify(await visibility(20,process.argv[2]),null,2))
}
