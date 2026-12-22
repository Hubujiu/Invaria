import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bus } from '../../commands/index.mjs'
import { hash } from '../../core/util.mjs'
import { session } from '../../watch.mjs'
import { fixture,repo } from '../../test/helpers.mjs'
import { equivalent } from '../guards.mjs'

const api = root=>(name,args={})=>bus.dispatch(name,args,{root})
const sample = file=>fs.readFileSync(path.join(repo,'examples/plugins/rules',file),'utf8')
const caller = 'src/call.ts', target = 'src/target.ts'
const files = {
  [caller]:'export function run(cb:any){ /*🌊*/ cb(1) }',
  [target]:'export function Target(x:number){return x}'
}
const manifest = {kind:'symbol-provider',languages:['lang-ecmascript'],version:'1'}
const lsp = `
import fs from 'node:fs'
import {createMessageConnection,StreamMessageReader,StreamMessageWriter} from '${import.meta.resolve('vscode-jsonrpc/node')}'
const rpc = createMessageConnection(new StreamMessageReader(process.stdin),new StreamMessageWriter(process.stdout))
const docs = new Map()
const note = data=>fs.appendFileSync('requests',JSON.stringify(data)+'\\n')
rpc.onRequest('initialize',()=>({capabilities:{textDocumentSync:2,definitionProvider:true}}))
rpc.onNotification('textDocument/didOpen',({textDocument:doc})=>{
  docs.set(doc.uri,doc.text)
  note(['open',doc.uri])
})
rpc.onNotification('textDocument/didChange',({textDocument:doc,contentChanges:[edit]})=>{
  note(['change',doc.uri,edit.range.end])
  docs.set(doc.uri,edit.text)
})
rpc.onNotification('textDocument/didClose',({textDocument:doc})=>{
  note(['close',doc.uri])
  docs.delete(doc.uri)
})
rpc.onRequest('textDocument/definition',({textDocument:doc,position})=>{
  const text = docs.get(doc.uri)
  if (text.startsWith('// crash')) process.exit(2)
  if (text.startsWith('// timeout')) return new Promise(()=>{})
  if (text.startsWith('// malformed')) return {uri:doc.uri,range:{start:{line:-1,character:0}}}
  if (!text.split('\\n')[position.line]?.slice(position.character).startsWith('cb(')) throw Error('Bad UTF-16 column')
  const uri = [...docs.keys()].find(x=>x.endsWith('/target.ts'))
  if (!uri) return null
  const start = {line:docs.get(uri).split('\\n').findIndex(s=>s.includes('Target')),character:16}
  return [{targetUri:uri,targetSelectionRange:{start,end:{...start,character:22}}},
    {uri:'file:///outside.ts',range:{start,end:start}}]
})
rpc.listen()
`
const check = (facts,provider)=>{
  assert.equal(facts.calls.length,0)
  assert.equal(facts.uncertainties[0].evidence.candidateSetClosed,false)
  assert.deepEqual(facts.uncertainties[0].evidence.symbolHints,[{provider,symbolId:target+'#Target'}])
}

export const cases = {
  'open-dispatch':()=>fixture('review',async(root,put)=>{
    const run = api(root)
    const file = 'src/client/dispatch.ts'
    put({[file]:"import { Publish } from '../publishing/api.ts'\nexport function Dispatch(){ globalThis[key]() }\nfunction Local(){}",
      'plugin.mjs':`
      export const manifest = {id:'symbols-local',kind:'symbol-provider',version:'1',languages:['lang-ecmascript']}
      export function symbols({points}) {
        const sites = points.filter(p=>p.file.endsWith('dispatch.ts'))
        return {hints:sites.map(site=>({site,definition:{file:site.file,line:3,column:1}}))}
      }`})
    await run('sync',{initFromRepo:true})
    const read = async ()=>(await run('model')).model.uncertainties.find(u=>u.site.file===file)
    const before = await read()
    assert.equal(before.action,'block')
    await run('plugin install',{source:'plugin.mjs'})
    const hinted = await read()
    assert.deepEqual(hinted.evidence.symbolHints,[{provider:'symbols-local',symbolId:file+'#Local'}])
    assert.equal(hinted.action,'block')
    assert.equal(hinted.scope,'CRITICAL_PROTECTED')
    assert.deepEqual(hinted.targetModules,['client','publishing'])
    assert.deepEqual(hinted.entities,['documents'])
    assert.equal(hinted.truth,'unknown')
    assert(!(await run('facts')).facts.calls.some(c=>c.from===hinted.enclosing))
  }),
  'scip-index':()=>fixture({...files,'plugin.json':{...manifest,id:'symbols-ci',provider:'scip',
    index:'index.scip',digests:'sources.json'},'sources.json':{[target]:hash(files[target])}},async(root,put)=>{
    const run = api(root)
    const [{IndexSchema},{create,toBinary}] = await Promise.all([import('@scip-code/scip'),import('@bufbuild/protobuf')])
    const column = Buffer.byteLength(files[caller].slice(0,files[caller].lastIndexOf('cb(')))
    const symbol = 'scip-typescript npm sample 1 Target().'
    const doc = create(IndexSchema,{documents:[
      {relativePath:caller,text:files[caller],positionEncoding:1,occurrences:[{range:[0,column,column+2],symbol}]},
      {relativePath:target,positionEncoding:2,occurrences:[{symbolRoles:1,symbol,
        typedRange:{case:'singleLineRange',value:{line:0,startCharacter:16,endCharacter:22}}}]}
    ]})
    fs.writeFileSync(path.join(root,'index.scip'),toBinary(IndexSchema,doc))
    await run('plugin install',{source:'plugin.json'})
    const {facts} = await run('facts')
    check(facts,'symbols-ci')
    assert.deepEqual((await run('sync')).builds[0].stats.symbolQueries,[])
    const {id} = facts.uncertainties[0]
    assert.equal((await run('refs',{target:'Target',kind:'unknown'})).items[0].uncertaintyId,id)
    await run('uncertainty dismiss',{id,rationale:'index-assisted'})
    put({[target]:files[target].replace('return x','return x+1')})
    assert.deepEqual((await run('sync')).stale,[id])
    const next = (await run('facts')).facts
    assert.deepEqual(next.symbolProviders[0].skipped,[target])
    assert(!next.uncertainties[0].evidence.symbolHints)
    await run('sync',{full:true})
    equivalent(next,(await run('facts')).facts,'SCIP stale file')
  }),
  'lsp-buffers':()=>fixture({...files,'mock.mjs':lsp,'plugin.json':{...manifest,id:'symbols-live',provider:'lsp',
    runtime:process.execPath,entry:'mock.mjs',languageId:'typescript',timeoutMs:4000}},async(root,put)=>{
    const client = session(root,'human')
    const run = async (name,args={})=>{
      const result = await client.invoke(name,args)
      assert(!result.error,JSON.stringify(result.error))
      return result
    }
    try {
      await run('plugin install',{source:'plugin.json'})
      check((await run('facts')).facts,'symbols-live')
      put({[target]:'\n'+files[target]})
      await run('sync')
      check((await run('facts')).facts,'symbols-live')
      put({[target]:null})
      await run('sync')
      assert(!(await run('facts')).facts.uncertainties[0].evidence.symbolHints)
      assert.equal(client.pool.starts,1)
      const requests = fs.readFileSync(path.join(root,'requests'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
      assert.deepEqual(requests.map(r=>r[0]),['open','open','change','close'])
      assert.deepEqual(requests[2][2],{line:0,character:files[target].length})
      await run('plugin remove',{id:'symbols-live'})
      assert.equal(client.pool.channels.size,0)
    } finally { client.close() }
  }),
  'lsp-recovery':()=>fixture({...files,'mock.mjs':lsp,'plugin.json':{...manifest,id:'symbols-live',provider:'lsp',
    runtime:process.execPath,entry:'mock.mjs',languageId:'typescript',timeoutMs:1200}},async(root,put)=>{
    const client = session(root,'human')
    try {
      const run = (name,args={})=>client.invoke(name,args)
      assert(!(await run('plugin install',{source:'plugin.json'})).error)
      for (const [problem,code] of [['malformed','PLUGIN_CONTRACT'],['crash','PLUGIN_FAILED'],['timeout','PLUGIN_FAILED']]) {
        put({[caller]:'// '+problem+'\n'+files[caller]})
        const before = await run('status')
        assert.equal((await run('sync')).error?.code,code)
        assert.equal(client.pool.channels.size,0)
        assert.deepEqual(await run('status'),before)
        put({[caller]:'// after '+problem+'\n'+files[caller]})
        assert(!(await run('sync')).error)
        check((await run('facts')).facts,'symbols-live')
      }
      assert.equal(client.pool.starts,4)
      put({'mock.mjs':lsp.replace('textDocumentSync:2','textDocumentSync:0')})
      assert.equal((await run('sync')).error?.code,'PLUGIN_CONTRACT')
    } finally { client.close() }
  }),
  'declarative-anchors':()=>fixture({'pack.json':sample('store.json'),
    'src/a.ts':"import {auditTable,write,reflect} from 'example-store'; export const audit=auditTable; export function run(q:any){write('audit');write(q);reflect();}",
    'src/b.ts':"import {reflect} from 'example-store'; function write(k:any){}; export function other(){write('audit')}"},async(root,put)=>{
    const run = api(root)
    await run('plugin install',{source:'pack.json'})
    const {facts} = await run('facts')
    assert.equal(facts.resources.length,1)
    assert.deepEqual(facts.accesses.map(a=>[a.from,a.kind,a.binding]),[['src/a.ts#run','write','src/a.ts#audit']])
    assert.deepEqual(facts.uncertainties.map(u=>u.kind),['dynamic-key','reflection'])
    assert.equal(facts.uncertainties[1].subject.effectBound,'may-call')
    const original = fs.readFileSync(path.join(root,'src/a.ts'),'utf8')
    put({'src/a.ts':'// comment\n'+original})
    const move = await run('sync')
    assert.equal(move.builds[0].stats.liftedFiles,0)
    const moved = (await run('facts')).facts
    assert.equal(moved.accesses[0].line,2)
    await run('sync',{full:true})
    equivalent(moved,(await run('facts')).facts,'relocated pack')
    put({'src/a.ts':original})
    await run('plugin disable',{id:'fw-store'})
    assert.equal((await run('facts')).facts.accesses.length,0)
    await run('plugin enable',{id:'fw-store'})
    equivalent(facts,(await run('facts')).facts,'re-enable rules')
  }),
  'query-pack':()=>fixture({'pack.json':sample('queue.json'),'send.scm':sample('send.scm'),
    'src/A.java':'import service.Queue; class A { static void f(String q){ Queue.send("stock"); Queue.send(q); Queue.check("x"); }}'},
  async(root,put)=>{
    const run = api(root)
    await run('plugin install',{source:'pack.json'})
    const {facts} = await run('facts')
    assert.deepEqual(facts.operations.map(a=>[a.method,a.resourceName]),[['send','stock']])
    assert(facts.uncertainties.some(u=>u.kind==='dynamic-key' && u.plugin==='fw-queue'))
    put({'send.scm':sample('send.scm').replace('"send"','"check"')})
    const edit = await run('sync')
    assert.equal(edit.builds[0].stats.parsedFiles,0)
    assert.equal(edit.builds[0].stats.durability.highest,'HIGH')
    assert.deepEqual((await run('facts')).facts.operations.map(a=>a.method),['check'])
    const before = await run('status')
    put({'send.scm':'(identifier) @other'})
    await assert.rejects(run('sync'),/capture @site/)
    assert.deepEqual(await run('status'),before)
  })
}
