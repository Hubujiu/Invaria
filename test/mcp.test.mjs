import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { invoke, tools } from '../src/tools.mjs'
import { fixture, market, project, run } from './helpers.mjs'
import { server } from '../integrations/mcp/server.mjs'

const rpc = (id,method,params) => JSON.stringify({jsonrpc:'2.0', id, method, params})
const call = (id, name, args) => rpc(id,'tools/call',{name:'invaria_'+name,arguments:args})

test('stdio handles absent parameters, notifications, malformed requests and recovery', () => {
  const input = [
    '',rpc(1,'initialize'),rpc(undefined,'notifications/initialized'),rpc(2,'no-such-method'),
    rpc('bad','tools/list',null),rpc(null,'ping'),rpc(3,'tools/call',{name:'invaria_guide',arguments:[]}),
    '{"jsonrpc":"2.0","id":4,"id":5,"method":"ping"}',call(6,'guide')
  ].join('\n')
  const result = run(['integrations/mcp/server.mjs'],{input})
  assert.equal(result.status,0,result.stderr)
  const rows = result.stdout.trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.map(row=>row.id),[1,2,'bad',null,3,null,6])
  assert.deepEqual(rows.slice(1,-1).map(row=>row.error.code),[-32601,-32602,-32600,-32602,-32700])
  assert.deepEqual(rows.at(-1).result.structuredContent,invoke('guide'))
})

test('the actual stdio server exposes only read-only tools with operator-controlled scope', () => {
  const input = [
    rpc(1,'initialize',{protocolVersion:'2025-06-18'}), rpc(undefined,'notifications/initialized'),
    rpc(2,'tools/list'), call(3,'search',{query:'stock.set'}), call(4,'files',{src:'.'}),
    call(5,'read',{file:'../package.json'}), call(6,'check',{}), call(7,'files',{root:'..'}),
    'not json', rpc(8,'ping')
  ].join('\n')
  const result = run(['integrations/mcp/server.mjs','--root',market],{input})
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stderr,'')
  const rows = result.stdout.trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.map(row=>row.id),[1,2,3,4,5,6,7,null,8])
  assert.equal(rows[0].result.protocolVersion,'2025-06-18')
  const catalog = rows[1].result.tools
  assert.deepEqual(catalog.map(t=>t.name),tools.map(t=>'invaria_'+t.name))
  for (const tool of catalog) {
    assert.equal(tool.annotations.readOnlyHint,true)
    assert.ok(!('root' in tool.inputSchema.properties) && !('src' in tool.inputSchema.properties))
  }
  const search = rows[2].result
  assert.equal(search.isError,false)
  assert.deepEqual(search.structuredContent,JSON.parse(search.content[0].text))
  assert.equal(search.structuredContent.total,2)
  assert.equal(rows[3].error.code,-32602)
  assert.equal(rows[4].result.structuredContent.error.code,'INVALID_CITATION')
  assert.equal(rows[5].error.code,-32602)
  assert.equal(rows[6].result.isError,true)
  assert.equal(rows[7].error.code,-32700)
  assert.deepEqual(rows[8].result,{})
})

test('all tool results agree with direct calls, including pinned Git comparisons and stale rejection', t => {
  const {root,put,git} = fixture(t, {'src/a':'alpha\nbeta\n'})
  git('init','-q')
  git('add','.')
  git('commit','-qm','base')
  put('src/a','alpha\nsecond\n')
  let response
  const request = server(root, data=>{response=data})
  const {snapshot} = invoke('files',{},root)
  const args = {
    guide: {layer:'L3'}, files: {hashes:true}, search: {query:'alpha'}, read:{file:'src/a'},
    context: {ranges:['src/a:2']}, diff: {base:'HEAD'},
    verify: {snapshot,question:'What changed?',unknowns:[],claims:[{layer:'L2',text:'second',evidence:['src/a:2']}]}
  }
  for (const {name} of tools) {
    request(call(1,name,args[name]))
    assert.equal(response.result.isError,false)
    assert.deepEqual(response.result.structuredContent,invoke(name,args[name],root))
  }
  put('src/a','third')
  request(call(2,'verify',args.verify))
  assert.equal(response.result.structuredContent.error.code,'STALE_SNAPSHOT')
  request(call(3,'read',{file:'src/a'}))
  assert.equal(response.result.structuredContent.source,'third')
})

test('verification can include explicitly selected configuration through the MCP operator', () => {
  const {src,...report} = JSON.parse(fs.readFileSync(path.join(project,'examples/market.review.json')))
  const request = server(market, response=>{
    assert.equal(response.result.isError,false)
    assert.equal(response.result.structuredContent.citations,6)
  },src)
  request(call(2,'verify',report))
})
