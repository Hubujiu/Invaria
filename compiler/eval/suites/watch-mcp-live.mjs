import { surfaces } from '../guards.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn,spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { bus } from '../../commands/index.mjs'
import { transaction } from '../../core/store.mjs'
import { fixture,repo } from '../../test/helpers.mjs'
import { dynamicSource } from './resolution-loop.mjs'

const cli = path.join(repo,'compiler/cli.mjs')
const server = path.join(repo,'integrations/mcp/server.mjs')
function invoke(root,...args) {
  const r = spawnSync(process.execPath,[cli,'--root',root,...args],{encoding:'utf8',timeout:15000})
  assert.equal(r.signal,null)
  return {code:r.status,body:JSON.parse(r.stdout || r.stderr)}
}
function open(script,root,...args) {
  const child = spawn(process.execPath,[script,...args,'--root',root],{stdio:['pipe','pipe','pipe']})
  let stderr = '',id = 0
  child.stderr.on('data',c=>{stderr+=c})
  const channel = createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
  async function next() {
    const signal = AbortSignal.timeout(12000)
    const row = await Promise.race([channel.next(),once(signal,'abort').then(()=>{throw Error('Timeout '+stderr)})])
    assert(!row.done,'Process exited '+stderr)
    return JSON.parse(row.value)
  }
  async function rpc(method,params) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n')
    const response = await next()
    assert.equal(response.id,id)
    assert(!response.error,JSON.stringify(response.error))
    return response.result
  }
  async function call(name,args={}) {
    const response = await rpc('tools/call',{name:'invaria_'+name,arguments:args})
    assert.deepEqual(JSON.parse(response.content[0].text),response.structuredContent)
    assert.equal(response.isError,!!response.structuredContent.error)
    return response.structuredContent
  }
  async function close() {
    if (child.exitCode !== null || child.signalCode) return
    const done = once(child,'exit')
    if (script===cli) child.kill('SIGTERM')
    else child.stdin.end()
    const stop = setTimeout(()=>child.kill('SIGKILL'),2500)
    const [code,signal] = await done
    clearTimeout(stop)
    assert.equal(code,0,stderr+' '+signal)
  }
  return {next,call,rpc,close}
}

const source = 'src/orders/checkout.ts'
export const cases = {
  'review-history':()=>fixture('review',async root=>{
    const mcp = open(server,root)
    try {
      const sync = invoke(root,'sync','--init-from-repo').body
      assert.equal(sync.verdict,'blocked')
      const {id} = (await mcp.call('uncertainties')).items[0]
      const args = {id,to:'src/publishing/api.ts#Publish',rationale:'checked call site',generationId:sync.generationId}
      assert.equal((await mcp.call('uncertainty_resolve',{...args,actor:'human'})).error.code,'INVALID_ACTOR')
      const after = await mcp.call('uncertainty_resolve',args)
      assert.equal(after.verdict,'pass')
      const evidence = await mcp.call('assumptions',{actor:'ai'})
      assert.equal(evidence.staticTruth,'unknown')
      assert.equal(evidence.summary.ai,1)
      const history = await mcp.call('history')
      assert.deepEqual(history,invoke(root,'history').body)
      assert.deepEqual(history.items.map(r=>[r.command,r.actor]),[['uncertainty resolve','ai'],['sync','human']])
      const exported = await mcp.call('resolutions_export')
      const saved = JSON.parse(fs.readFileSync(exported.file,'utf8')).resolutions
      assert.equal(saved[0].provenance.actor,'ai')
      const undo = await mcp.call('undo',{id:history.items[0].id,generationId:after.generationId})
      assert.equal(undo.verdict,'blocked')
      assert.equal(undo.change.undoOf,history.items[0].id)
      assert.equal((await mcp.call('assumptions')).summary.ai,0)
      assert.equal((await mcp.call('undo')).error.code,'HUMAN_REQUIRED')
      assert.equal((await mcp.call('status')).generationId,undo.generationId)
    } finally { await mcp.close() }
  }),
  'mcp-worker':()=>fixture({
    'src/a.demo':'one',
    'plugin.json':{id:'lang-test',kind:'language',extensions:['.demo'],version:'1',transport:'jsonrpc',
      runtime:process.execPath,entry:'worker.mjs'},
    'worker.mjs':`
      import fs from 'node:fs'
      import {createInterface} from 'node:readline'
      for await (const body of createInterface({input:process.stdin})) {
        const {id,method,params} = JSON.parse(body)
        fs.appendFileSync('seen',JSON.stringify([process.pid,method])+'\\n')
        if (params.files?.['src/a.demo']==='crash') process.exit(2)
        const result = method==='probe'?{ok:true}:{symbols:[],anchors:[]}
        console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
      }`
  },async(root,put)=>{
    const mcp = open(server,root)
    try {
      assert.equal((await mcp.call('plugin_install',{source:'plugin.json'})).verdict,'pass')
      put({'src/a.demo':'two'})
      const ok = await mcp.call('sync')
      assert.equal(ok.verdict,'pass')
      put({'src/a.demo':'crash'})
      assert.equal((await mcp.call('sync')).error.code,'PLUGIN_FAILED')
      assert.equal((await mcp.call('status')).generationId,ok.generationId)
      put({'src/a.demo':'three'})
      assert.equal((await mcp.call('sync')).verdict,'pass')
      const calls = fs.readFileSync(path.join(root,'seen'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
      assert.deepEqual(calls.map(r=>r[1]),['probe','parse','parse','parse','parse'])
      assert.equal(new Set(calls.slice(0,4).map(r=>r[0])).size,1)
      assert.notEqual(calls.at(-1)[0],calls[0][0])
    } finally { await mcp.close() }
  }),
  'live-generation':() => fixture('polyglot/typescript',async (root,put)=>{
    const mcp = open(server,root)
    let watcher
    try {
      const greeting = await mcp.rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'eval',version:'3'}})
      assert.equal(greeting.protocolVersion,'2025-06-18')
      const {tools} = await mcp.rpc('tools/list',{})
      assert.deepEqual(tools,bus.mcpTools())
      const help = invoke(root,'--describe').body
      surfaces(help,tools)
      assert.deepEqual(await mcp.call('route',{}),invoke(root,'route').body)
      const sync = invoke(root,'sync','--init-from-repo')
      assert.equal(sync.code,0)
      assert.equal((await mcp.call('route',{entity:'stock'})).generationId,1)
      watcher = open(cli,root,'watch','--debounce-ms','60')
      const first = await watcher.next()
      assert.equal(first.generationId,2)
      const saved = performance.now()
      put({[source]:dynamicSource})
      const changed = await watcher.next()
      assert.equal(changed.verdict,'blocked')
      const queue = await mcp.call('uncertainties',{status:'pending'})
      const saveToMcpMs = Math.round((performance.now()-saved)*10)/10
      assert.equal(queue.generationId,changed.generationId)
      const id = queue.items[0].id
      const info = await mcp.call('uncertainty_inspect',{id})
      assert.equal(info.uncertainty.scope,'CRITICAL_PROTECTED')
      assert.deepEqual(invoke(root,'op','uncertainty.inspect','--id',id).body,info)
      const resolution = await mcp.call('uncertainty_resolve',{id,to:'src/inventory/api.ts#Reserve',rationale:'reviewed path',
        generationId:info.generationId})
      assert.equal(resolution.verdict,'pass')
      const trace = invoke(root,'trace','Checkout','stock')
      assert.deepEqual(trace.body.items.map(i=>i.provenance),['ai','static','static'])
      for (let i=0;i<5;i++) put({[source]:dynamicSource.replace("('a',1)","('b',"+(i+2)+")")})
      const update = await watcher.next()
      assert(update.generationId > resolution.generationId)
      const stale = await mcp.call('uncertainty_inspect',{id})
      assert.equal(stale.uncertainty.status,'stale')
      assert(stale.code.source.includes("('b',6)"))
      assert.equal((await mcp.call('coverage')).statuses.stale,1)
      assert.equal((await mcp.call('route',{entity:'stock',generationId:1})).error.code,'GENERATION_CHANGED')
      await mcp.call('uncertainty_escalate',{id,rationale:'need review'})
      assert.equal((await mcp.call('uncertainty_dismiss',{id,rationale:'wrong actor'})).error.code,'HUMAN_REQUIRED')
      assert.equal(invoke(root,'uncertainty','dismiss',id,'--rationale','human reviewed').body.verdict,'pass')
      assert.equal((await mcp.call('uncertainty_inspect',{id})).uncertainty.resolution.provenance.actor,'human')
      return {actual:{watch:true,refresh:true,cliMcp:true},metrics:{commands:tools.length,saveToMcpMs},overBudget:saveToMcpMs>500,regression:'live-generation-regression'}
    } finally {
      await Promise.all([watcher?.close(),mcp.close()])
    }
  }),
  'concurrent-read':() => fixture({'src/m.ts':'export const n = 1\n'},async (root,put)=>{
    const watch = open(cli,root,'watch','--debounce-ms','50')
    try {
      const begin = await watch.next()
      for (let n=1;n<=3;n++) {
        await transaction(root,'read',async ({read})=>{
          const prior = read.latest()
          const source = read.source('src/m.ts')
          put({'src/m.ts':'export const n = '+(n+1)+'\n'})
          let final
          do { final = await watch.next() }
          while (!final.diff?.changed.length)
          assert(final.generationId > prior.generationId)
          assert.equal(read.latest().generationId,prior.generationId)
          assert.equal(read.source('src/m.ts'),source)
          const fresh = await bus.dispatch('read',{file:'src/m.ts'},{root})
          assert(fresh.generationId>prior.generationId)
          assert(fresh.source.endsWith(String(n+1)))
        })
      }
      assert((await bus.dispatch('status',{},{root})).generationId>=begin.generationId+3)
    } finally { await watch.close() }
  })
}
