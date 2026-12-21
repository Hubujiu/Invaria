// The release evaluation uses an actual stdio client. Keep SDK imports in
// this package so the CLI, including eval:sync, stays independent of it.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { release } from '../../compiler/verdict.mjs'

export async function exercise({file,pin,index},compact,fn) {
  const args=[fileURLToPath(new URL('./server.mjs',import.meta.url)),'--model',file,'--sha256',pin]
  if(compact)args.push('--compact')
  if(index)args.push('--index',index)
  const transport=new StdioClientTransport({command:process.execPath,args,env:{PATH:'/no/analysis'},stderr:'pipe'})
  const client=new Client({name:'invaria-eval',version:release})
  try {
    await client.connect(transport)
    assert.equal(client.getServerVersion().version,release)
    const catalog=await client.listTools()
    const names=catalog.tools.map(t=>{
      assert(t.annotations.readOnlyHint && !t.annotations.destructiveHint && !t.annotations.openWorldHint)
      return t.name
    })
    async function call(name,params) {
      const request={name:'invaria_'+name,arguments:params}
      const result=await client.callTool(request)
      assert(!result.isError && result.content?.length===1 && result.content[0].type==='text',name)
      return {request,text:result.content[0].text}
    }
    return await fn({names,call,catalog,instructions:client.getInstructions()})
  } finally { await client.close() }
}
