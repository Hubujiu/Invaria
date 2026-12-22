import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { session } from '../../watch.mjs'
import { bus } from '../../commands/index.mjs'
import { fixture,repo } from '../../test/helpers.mjs'

const worker = `
import {createInterface} from 'node:readline'
for await (const line of createInterface({input:process.stdin})) {
  const {jsonrpc,id,method,params}=JSON.parse(line)
  const key = Object.keys(params.files ?? {})[0]
  const text = params.files?.[key]
  if (text==='timeout') continue
  if (text==='crash') process.exit(2)
  const result = method==='probe'?{ok:true}:{symbols:[],anchors:[]}
  if (text==='bad') console.log('{"id":1,"id":2}')
  else console.log(JSON.stringify({jsonrpc,id:text==='wrong'?id+1:id,result}))
}`
const settings = {id:'lang-worker',kind:'language',version:'1',extensions:['.worker'],
  transport:'jsonrpc',runtime:process.execPath,entry:'worker.mjs',timeoutMs:700}
const source = 'src/file.worker'
export const cases = {
  'protocol-recovery':()=>fixture({'worker.json':settings,'worker.mjs':worker,[source]:'normal'},async(root,put)=>{
    const client = session(root,'human')
    try {
      const {pool} = client
      const first = await client.invoke('plugin install',{source:'worker.json'})
      assert.equal(first.verdict,'pass')
      assert.equal(pool.starts,1,'probe and parse must share a process')
      for (const [text,code] of [['bad','PLUGIN_CONTRACT'],['wrong','PLUGIN_CONTRACT'],
        ['crash','PLUGIN_FAILED'],['timeout','PLUGIN_FAILED']]) {
        put({[source]:text})
        const before = await client.invoke('status',{})
        const starts = pool.starts
        assert.equal((await client.invoke('sync',{})).error?.code,code)
        assert.deepEqual(await client.invoke('status',{}),before)
        put({[source]:'after '+text})
        assert.equal((await client.invoke('sync',{})).verdict,'pass')
        assert.equal(pool.starts,starts+1)
      }
      put({'worker.json':{...settings,maxRequests:1}})
      await client.invoke('sync',{})
      assert.equal(pool.channels.size,0)
      if (process.platform==='linux' && fs.existsSync('/proc/self/status')) {
        put({'worker.json':{...settings,maxRssMb:1}})
        assert.equal((await client.invoke('sync',{})).verdict,'pass')
        assert.equal(pool.channels.size,0)
      }
      put({'worker.json':settings})
      await client.invoke('sync',{})
      await client.invoke('plugin disable',{id:settings.id})
      assert.equal(pool.channels.size,0)
    } finally { client.close() }
  }),
  'static-parsers':()=>fixture({'src/a.py':'def f(x): x()','src/Main.java':'class Main { static int f(){return 1;} }',
    'src/example.sql':'create table t(id int)'}, async(root,put)=>{
    const client = session(root,'ai')
    try {
      const first = await client.invoke('sync',{})
      assert.equal(first.verdict,'pass')
      assert.equal(client.pool.starts,3)
      put({'src/a.py':'def f(x): x(1)','src/Main.java':'class Main { static int f(){return 2;} }'})
      const edit = await client.invoke('sync',{})
      assert.equal(client.pool.starts,3)
      const cold = await bus.dispatch('sync',{full:true},{root})
      assert.equal(edit.factsSha,cold.factsSha)
    } finally { client.close() }
    assert.equal(client.pool.channels.size,0)
  }),
  'external-worker':()=>fixture('plugins/sample',async root=>{
    const run = (name,args)=>bus.dispatch(name,args,{root})
    for (const file of ['language.mjs','framework.mjs','worker.json'])
      await run('plugin install',{source:path.join(repo,'examples/plugins',file)})
    const {facts} = await run('facts',{})
    assert.equal(facts.uncertainties[0].reason.code,'NO_RECEIVER')
    await run('plugin remove',{id:'link-demo'})
    await run('plugin install',{source:path.join(repo,'examples/plugins/manifest.json')})
    assert.deepEqual((await run('facts',{})).facts,facts)
  })
}
