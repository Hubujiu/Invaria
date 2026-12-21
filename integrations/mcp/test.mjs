import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readModel } from '../../compiler/verdict.mjs'
import { json, hash, snapshot } from '../../compiler/snapshot.mjs'
import { compile } from '../../compiler/model.mjs'
import { review } from '../../compiler/pr.mjs'
import { variations } from '../../compiler/test/variations.mjs'
import { fixture as boundary } from '../../compiler/test/boundary-cases.mjs'

const root=fileURLToPath(new URL('../../',import.meta.url))
const bridge=path.join(root,'examples/polyglot/bridge')
const file='src/orders/checkout.py'
const server=path.join(root,'integrations/mcp/server.mjs')
async function open(t,attack=false,source=bridge,compact=false) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-mcp-'))
  const repo=path.join(dir,'sources')
  const target=path.join(dir,'model.json')
  fs.cpSync(source,repo,{recursive:true})
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const base=snapshot(repo)
  if(attack&&path.basename(source)==='native') {
    const scenario=boundary('native')
    fs.writeFileSync(path.join(repo,scenario.file),attack==='unknown'?scenario.unknown:scenario.bad)
  } else if(attack)fs.writeFileSync(path.join(repo,file),variations('bridge',base.sources[file]).direct)
  // In the offline edition we can exercise the real protocol before installing
  // any analyzer. The server still has to verify the supplied snapshot against
  // the independently prepared workspace on every call.
  const fixture=path.join(root,'reports',path.basename(source),attack==='unknown'?'unknown':attack?'pr':'good','model.json')
  if(fs.existsSync(fixture)) fs.copyFileSync(fixture,target)
  else fs.writeFileSync(target,json(attack==='unknown'?compile(snapshot(repo)):attack?review(base,snapshot(repo)):compile(base)))
  const args=[server,'--model',target,'--root',repo,'--sha256',hash(fs.readFileSync(target))]
  if(compact)args.push('--compact')
  const transport=new StdioClientTransport({command:process.execPath,args,cwd:dir,env:{PATH:'/missing'},stderr:'pipe'})
  const client=new Client({name:'invaria-acceptance',version:'1.0.0'})
  await client.connect(transport)
  t.after(()=>client.close())
  const call=(key,data)=>client.callTool({name:'invaria_'+key,arguments:data})
  async function query(key,data={}) {
    const result=await call(key,data)
    assert(!result.isError,JSON.stringify(result))
    assert.equal(result.content.length,1)
    return JSON.parse(result.content[0].text)
  }
  return {client,query,call,repo,target}
}

test('official MCP stdio transport discovers read-only tools, routes and traces four languages',async t=>{
  const {client,query,call,target}=await open(t)
  const {tools}=await client.listTools()
  assert.deepEqual(tools.map(x=>x.name).sort(),
    ['changes','coverage','deps','explain','find','findings','impact','read','refs','route','search','trace'].map(n=>'invaria_'+n))
  assert(tools.every(t=>t.annotations.readOnlyHint && !t.annotations.openWorldHint && !t.annotations.destructiveHint))
  const list=await query('find')
  assert.equal(list.rows[0].id,'stock')
  assert.equal((await query('find',{query:'Reserve'})).rows[0].id,'src/inventory/mod.rs#Reserve')
  assert.deepEqual((await query('search',{query:'Reserve',offset:1000001})).rows,[])
  assert((await call('find',{offset:1000001})).isError)
  assert((await call('search',{query:'Reserve',offset:67108865})).isError)
  for (const args of [{kind:'invoke'},{direction:'both'},{target:'../host'},{module:'imaginary'},{limit:31}])
    assert((await call('refs',{target:'stock',...args})).isError)
  const written=await query('refs',{target:'stock',kind:'write'})
  assert.equal(written.rows[0].kind,'write')
  assert.equal(written.rows[0].line,6)
  const outgoing=await query('refs',{target:file,direction:'out',kind:'call'})
  assert(outgoing.rows.some(s=>s.to==='src/inventory/mod.rs#Reserve'))
  const result=await query('route',{entity:'stock',entry:'Reserve'})
  assert.deepEqual(result.sites.map(x=>x.line),[11,7,6,6])
  assert.match(result.sites.at(-1).source,/Stock\[sku\] -= qty/)
  const loc=await query('route',{entity:'stock',entry:'Reserve',includeSource:false})
  assert(loc.sites.every(site=>!Object.hasOwn(site,'source')))
  const impact=await query('impact',{target:'stock'})
  assert.equal(impact.rows[0].kind,'write')
  assert.equal(impact.rows.at(-1).from,file+'#Checkout')
  assert.equal(impact.rows.at(-1).distance,4)
  const page=await query('impact',{target:'stock',limit:1,depth:1})
  assert.equal(page.next,1)
  assert(page.depthLimited)
  assert.deepEqual((await query('findings')).rows,[])
  const text=await query('read',{file,line:11,lines:1})
  assert.equal(text.source,readModel(target).sources[file].split('\n')[10])
  const cp=spawnSync(process.execPath,[path.join(root,'compiler/cli.mjs'),'impact','stock','--model',target],{encoding:'utf8'})
  assert.equal(cp.status,0)
  assert.deepEqual(JSON.parse(cp.stdout),impact)
  for (const args of [{file:'../../private',line:1},{file:'/etc/hosts',line:1},{file,line:1,lines:13},
     {file,line:1,root:'/other'},{file:'constructor',line:1}]) {
    assert((await call('read',args)).isError,JSON.stringify(args))
  }
})
test('MCP gate returns real blocked status, does not expose write APIs and rejects stale workspace queries',async t=>{
  const {client,query,call,repo}=await open(t,true)
  const issues=await query('findings')
  assert.equal(issues.exit,1)
  assert.equal(issues.rows[0].file,file)
  assert.equal(issues.rows[0].line,12)
  assert.equal(issues.rows[0].state,'added')
  const proof=await query('explain',{id:issues.rows[0].id})
  assert.equal(proof.rule,'OWNER_WRITE')
  assert.equal(proof.trustedOwner,'inventory')
  assert.equal(proof.rows[0].line,12)
  assert.equal(proof.exit,1)
  const refs=await query('refs',{target:'stock',kind:'write',module:'orders'})
  assert.equal(refs.exit,1)
  assert.deepEqual(refs.rows[0].findings,[issues.rows[0].id])
  assert((await call('explain',{id:'unknown'})).isError)
  assert.equal((await query('route',{entity:'stock',entry:'Reserve'})).sites[0].label,'OWNER_WRITE')
  assert(!(await client.listTools()).tools.some(t=>/edit|shell|exec|check|approve/.test(t.name)))
  fs.appendFileSync(path.join(repo,file),'\n')
  for (const tool of ['find','findings']) {
    const stale=await call(tool,{})
    assert(stale.isError)
    assert.match(stale.content[0].text,/Stale model/)
  }
})
test('select one channel in the five-language hybrid without exposing the other channel source',async t=>{
  const {query,call}=await open(t,false,path.join(root,'examples/polyglot/hybrid'))
  const params={entity:'stock',entry:'Reserve',caller:'src/orders/terminal.cs#Place'}
  const answer=await query('route',params)
  assert.equal(answer.externalSites,2)
  assert.equal(answer.sites[0].resolution,'pinvoke')
  assert.equal(answer.sites[0].library,'libwarehouse.so')
  assert(!JSON.stringify(answer).includes('checkout.py'))
  assert((await call('route',{...params,caller:'src/nonexistent'})).isError)
})

test('server refuses a wrong pin before starting the protocol',()=>{
  const p=spawnSync(process.execPath,[server,'--model',path.join(root,'package.json'),'--sha256','0'.repeat(64)],{encoding:'utf8'})
  assert.equal(p.status,2)
  assert.equal(p.stdout,'')
  assert.match(p.stderr,/SHA-256/)
})

test('compact discovery and routes use one read-only schema and exactly the CLI text',async t=>{
  const {client,call,target}=await open(t,false,path.join(root,'examples/polyglot/hybrid'),true)
  const {tools}=await client.listTools()
  assert.deepEqual(tools.map(t=>t.name),['invaria_route'])
  assert(tools[0].annotations.readOnlyHint)
  const catalog=await call('route',{})
  assert.equal(catalog.content[0].text,'PASS\nstock · inventory · Reserve\n')
  const caller='src/orders/terminal.cs#Place'
  for(const includeSource of [true,false]){
    const answer=await call('route',{entity:'stock',entry:'Reserve',caller,includeSource})
    const cli=spawnSync(process.execPath,[path.join(root,'compiler/cli.mjs'),'route','stock','Reserve',
      '--caller',caller,'--model',target,...(includeSource?[]:['--locations'])],{encoding:'utf8'})
    assert.equal(cli.status,0,cli.stderr)
    assert.equal(answer.content[0].text,cli.stdout)
    assert.equal(answer.content.length,1)
    assert(!answer.structuredContent)
    assert(!cli.stdout.includes('checkout.py'))
  }
  for(const bad of [{offset:-1},{caller},{entity:'stock',offset:0},{entry:'Reserve'},{file:'src/anything'}])
    assert((await call('route',bad)).isError)
})

test('compact mode keeps blocked diagnostics, refuses stale models, and cannot expose other tools',async t=>{
  const {call,repo}=await open(t,true,bridge,true)
  assert.match((await call('route',{})).content[0].text,/^BLOCKED/)
  const params={entity:'stock',entry:'Reserve',includeSource:false}
  const answer=await call('route',params)
  assert.match(answer.content[0].text,/BLOCKED/)
  assert.match(answer.content[0].text,/OWNER_WRITE src\/orders\/checkout\.py:12:/)
  assert((await call('read',{file,line:1})).isError)
  fs.appendFileSync(path.join(repo,file),'\n')
  for(const args of [{},params]){
    const result=await call('route',args)
    assert(result.isError)
    assert.match(result.content[0].text,/Stale model/)
  }
})

test('build-specific MCP navigation keeps aggregate status and exact macro origin, compact or full',async t=>{
  const source=path.join(root,'examples/boundaries/native')
  const {client,query,call}=await open(t,true,source)
  const {tools}=await client.listTools()
  for(const item of tools)assert.deepEqual(item.inputSchema.properties.variant.enum,['default','fast'])
  const info=await query('findings')
  assert.equal(info.variant,'default')
  assert.equal(info.rows[0].variant,'fast')
  assert.equal(info.exit,1)
  const reason=await query('explain',{id:info.rows[0].id})
  assert.equal(reason.findingVariant,'fast')
  const origin=reason.rows[0].proof.origin
  assert.equal(origin.file,'src/ledger/operations.h')
  assert.match((await query('read',{file:origin.file,line:origin.line,lines:1})).source,/#define DEBIT/)
  for(const variant of ['fast','default','fast']) {
    const result=await query('route',{entity:'stock',entry:'Reserve',variant})
    assert.equal(result.exit,1)
    assert.equal(result.variant,variant)
    assert.equal(result.sites[0].variant,'fast')
    assert(result.sites.some(site=>site.proof?.detail==='Writer::apply'))
    const impact=await query('impact',{target:'stock',depth:1,variant})
    assert.equal(impact.rows.some(r=>r.from==='src/catalog/available.c#Available'&&r.kind==='write'),variant==='fast')
    const refs=await query('refs',{target:'stock',variant,kind:'write',module:'catalog'})
    assert.equal(refs.exit,1)
    assert.equal(refs.total,variant==='fast'?1:0)
    if(variant==='fast'){
      assert.deepEqual(refs.rows[0].findings,[info.rows[0].id])
      assert.deepEqual(refs.rows[0].proof.origin,origin)
    }
  }
  assert((await call('route',{entity:'stock',entry:'Reserve',variant:'never'})).isError)
  const compact=await open(t,true,source,true)
  const result=await compact.call('route',{entity:'stock',entry:'Reserve',variant:'fast',includeSource:false})
  assert(!result.isError)
  assert.match(result.content[0].text,/BUILD fast/)
  assert.match(result.content[0].text,/OWNER_WRITE/)
})

test('callback groups retain both build obligations and every original diagnostic ID',async t=>{
  const {call,query}=await open(t,'unknown',path.join(root,'examples/boundaries/native'))
  const flat=await query('findings')
  const folded=await query('findings',{groupCallbacks:true})
  assert.equal(folded.exit,1)
  assert.equal(folded.sites,flat.total)
  const groups=folded.rows.filter(r=>r.contract)
  assert.deepEqual(groups.map(r=>r.variant),['default','fast'])
  for(const group of groups){
    const page=await query('findings',{related:group.id})
    assert.equal(group.count,page.total)
    assert(page.rows.every(d=>d.variant===group.variant))
    for(const d of page.rows)assert.deepEqual(d,flat.rows.find(r=>r.id===d.id))
  }
  for(const query of [{related:'n/a'},{related:groups[0].id,groupCallbacks:true}])
    assert((await call('findings',query)).isError)
})
