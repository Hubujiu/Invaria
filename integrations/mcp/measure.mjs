// Measure the client-visible strings of the actual SDK protocol. No model calls.
// Replays the same known entity in both modes. Tool lists are charged separately.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { encode } from 'gpt-tokenizer/encoding/o200k_base'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hash, json } from '../../compiler/snapshot.mjs'
import { readModel, selectVariant } from '../../compiler/verdict.mjs'
import { route } from '../../compiler/route.mjs'

const root=fileURLToPath(new URL('../../',import.meta.url))
const out=path.join(root,'output/prod')
const tokens=data=>encode(typeof data==='string'?data:JSON.stringify(data)).length
const stats={encoding:'o200k_base',sdk:'@modelcontextprotocol/sdk',samples:{}}
function fixture(project,state='good'){
  const dir=project==='market'?'accept':project==='typescript'?'polyglot/typescript':
    (['native','dispatch','sqlalchemy','jdbc'].includes(project)?'boundary/':'extended/')+project
  const reports=path.join(root,'reports',project,state)
  const latest=path.join(root,'output',dir,state)
  const file=path.join(fs.existsSync(latest)?latest:reports,'model.json')
  const pin=hash(fs.readFileSync(file))
  return {file,pin,model:readModel(file,pin)}
}
async function withClient({file,pin,model},compact,run){
  const args=[path.join(root,'integrations/mcp/server.mjs'),'--model',file,'--sha256',pin]
  if(compact)args.push('--compact')
  const transport=new StdioClientTransport({command:process.execPath,args,env:{PATH:'/no/tools'},stderr:'pipe'})
  const client=new Client({name:'invaria-measure',version:'1.0.0'})
  await client.connect(transport)
  try {
    const catalog=await client.listTools()
    assert.equal(catalog.tools.length,compact?1:11)
    const metadata={tools:tokens(catalog),instructions:tokens(client.getInstructions())}
    const key=compact?'compact':'default'
    // A matrix exposes the actual build names in its tool schema. Account
    // for those bytes instead of pricing it as a single-build catalog.
    if(!model.checks){
      stats[key]??=metadata
      assert.deepEqual(stats[key],metadata)
    }
    async function call(input){
      const request={name:'invaria_route',arguments:input}
      const r=await client.callTool(request)
      assert(!r.isError && r.content.length===1 && !r.structuredContent)
      const text=r.content[0].text
      return {text,request:tokens(request),response:tokens(text)}
    }
    return await run(call,metadata)
  }finally{await client.close()}
}
for(const [name,entity,entry,caller] of [
  ['warehouse','bulk','ReserveBulk'],
  ['market','stock','reserve'],
  ['hybrid','stock','Reserve','src/orders/terminal.cs'],
  ['cgo','stock','Reserve'],
  ['sqlite','stock','Reserve'],
  ['typescript','stock','Reserve'],
  ['native','stock','Reserve'],
  ['dispatch','stock','Reserve'],
  ['sqlalchemy','stock','Reserve'],
  ['jdbc','stock','Reserve']
]){
  const f=fixture(name)
  const full=tokens(Object.entries(f.model.sources).map(([file,body])=>file+'\n'+body).join('\n'))
  const sample={entity,entry,caller,full,modelSha256:f.pin}
  for(const compact of [false,true]){
    const result=await withClient(f,compact,async(call,meta)=>{
      async function measure(variant){
        const view=selectVariant(f.model,variant)
        const pair={}
        for(const includeSource of [true,false]){
          const input={entity,entry,caller,variant,...(!includeSource&&{includeSource})}
          const {text,request,response}=await call(input)
          if(compact)assert.equal(text,route(view,entity,entry,caller,includeSource))
          else {
            const data=JSON.parse(text)
            assert.equal(data.entity,entity)
            if(variant)assert.equal(data.variant,variant)
          }
          pair[includeSource?'route':'locations']={request,response,
            firstKnownRequest:meta.tools+meta.instructions+request+response}
        }
        return pair
      }
      const profile=await measure()
      if(f.model.checks){
        profile.catalog=meta
        profile.variants={}
        for(const {id} of f.model.checks) profile.variants[id]=await measure(id)
      }
      if(compact && name==='warehouse'){
        const ids=[]
        for(const offset of [0,8]){
          const {text}=await call(offset?{offset}:{})
          const rows=text.trim().split('\n')
          assert.equal(rows.shift(),'PASS')
          if(offset===0)assert.equal(rows.pop(),'next offset=8')
          ids.push(...rows.map(s=>s.split(' · ')[0]))
        }
        assert.deepEqual(ids,f.model.entities.map(e=>e.id))
      }
      return profile
    })
    sample[compact?'compact':'default']=result
  }
  for(const key of ['route','locations'])assert(sample.compact[key].response<sample.default[key].response)
  stats.samples[name]=sample
  console.log(name,'full',full,'default',sample.default.route.response,'compact',sample.compact.route.response,
    'locations',sample.compact.locations.response,'first-known',sample.compact.route.firstKnownRequest)
}
for(const state of ['review','relaxed']){
  await withClient(fixture('cgo',state),true,async call=>{
    const {text}=await call({entity:'stock',entry:'Reserve',includeSource:false})
    assert.match(text,/POLICY REVIEW REQUIRED/)
    assert.equal(text.includes('BLOCKED'),state==='relaxed')
    assert.match((await call({})).text,/POLICY REVIEW REQUIRED/)
  })
}
assert(stats.compact.tools<stats.default.tools/3)
fs.mkdirSync(out,{recursive:true})
fs.writeFileSync(path.join(out,'mcp-tokens.json'),json(stats))
console.log('PASS MCP tool lists and instructions',stats.default,stats.compact,'13 entities and two policy states')
