import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { fixture,run } from './helpers.mjs'
import { workspace } from './workspace.mjs'
import { visibility } from '../eval/m3/watch.mjs'

const request=(id,name,args={})=>JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',
  params:{name:'invaria_'+name,arguments:args}})
const program='integrations/mcp/server.mjs'
const rpc=(root,state,lines)=>{
  const r=run([program,'--root',root,'--state',state],{input:lines.join('\n')})
  assert.equal(r.status,0,r.stderr)
  return r.stdout.trim().split('\n').map(line=>JSON.parse(line))
}

test('A05 published MCP cannot initialize a missing index or escape its operator scope',async t=>{
  const w=workspace(t,{'app.ts':'export const ready = 1\n'})
  const state=join(fixture(t).root,'missing')
  const [absent]=rpc(w.root,state,[request(1,'status')])
  assert.equal(absent.result.structuredContent.error.code,'INDEX_REQUIRED')
  assert(!fs.existsSync(state))
  const {view}=await w.call('sync')
  w.put('app.ts','export const ready = 2\n')
  const [catalog,source,stale,...bad]=rpc(w.root,w.state,[
    '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    request(2,'read',{file:'app.ts'}),request(3,'status',{view:'v_invalid'}),
    request(4,'check'),request(5,'claim_submit'),request(6,'watch'),request(7,'pr'),request(8,'restore'),
    request(9,'sync'),request(10,'read',{file:'app.ts',ref:'HEAD'}),
    request(11,'status',{state}),request(12,'files',{exclude:'app.ts'}),
    request(13,'find',{names:['ready'],policy:w.policy}),request(14,'claim_approve',{id:'untrusted'})
  ])
  const {tools}=catalog.result
  assert(tools.some(t=>t.name==='invaria_knowledge'))
  for (const {inputSchema,annotations} of tools) {
    assert(annotations.readOnlyHint)
    for (const field of ['root','src','state','ref','include','exclude','key','policy']) {
      assert(!Object.hasOwn(inputSchema.properties,field))
    }
  }
  assert.equal(source.result.structuredContent.view,view)
  assert.equal(source.result.structuredContent.freshness,'as-of')
  assert.equal(source.result.structuredContent.source.trim(),'export const ready = 1')
  assert.equal(stale.result.structuredContent.error.code,'VIEW_CHANGED')
  assert(bad.every(r=>r.error?.code===-32602 || r.result?.structuredContent.error.code==='INVALID_INPUT'))
  assert.equal((await w.call('status')).view,view)
  assert(!fs.existsSync(state))
  assert.notEqual(run([program,'--state',w.state,'--src','.'],{input:''}).status,0)
  assert.notEqual((await w.call('sync')).view,view)
})

test('A05 reader process sees a completed generation and refreshed question after normal and atomic saves',async()=>{
  const result=await visibility(4)
  assert.equal(result.visible,4)
})

test('watch streams NDJSON and rejects invalid pacing and pretty printing',t=>{
  const w=workspace(t,{'a.ts':'export function f() {}'})
  const first=w.invoke('watch','--count','1')
  assert.equal(first.status,0)
  assert.equal(JSON.parse(first.stdout).event,'ready')
  for (const flags of [['--interval','0'],['--pretty'],['--ref','HEAD']]) {
    assert.equal(w.invoke('watch','--count','1',...flags).status,2)
  }
})
