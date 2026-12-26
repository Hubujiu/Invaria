// A05 protocol costs. Fixtures use scripted, signed decisions for replay.
// These interactions measure interface work and cannot score Agent competence.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { generateKeyPairSync } from 'node:crypto'

const main=process.env.MAIN
const product=dirname(resolve(process.env.CANDIDATE ?? join(import.meta.dirname,'../../src/cli.mjs')))
const {catalog,execute}=await import(join(product,'commands.mjs'))
const {encode}=createRequire(join(main,'package.json'))('gpt-tokenizer/encoding/o200k_base')
const {fixture}=await import(join(main,'compiler/test/helpers.mjs'))
const {batchFile,callers,warehouse}=await import(join(main,'compiler/eval/corpus.mjs'))
const {dynamicSource}=await import(join(main,'compiler/eval/suites/resolution-loop.mjs'))
const tokens=x=>encode(JSON.stringify(x)).length
const target='src/inventory/api.ts#Reserve'
const file='src/orders/checkout.ts'

async function measure(input,policy,callback) {
  return fixture(input,async (root,put)=>{
    const dir=fs.mkdtempSync(join(tmpdir(),'invaria-actions-'))
    const state=join(dir,'state'),trust=join(dir,'policy')
    let view
    const trace=[]
    async function run(name,fields={},role) {
      const args={...fields}
      if (role) Object.assign(args,{key:join(dir,role),request:'case-'+trace.length,'expect-view':view})
      else if (view) args.view=view
      const result=await execute(catalog.find(t=>t.name===name),{state,...args},root)
      view=result.view
      trace.push({name,request:tokens(args),response:tokens(result)})
      return result
    }
    try {
      policy.principals={}
      for (const role of ['analyst','maintainer']) {
        const {publicKey,privateKey}=generateKeyPairSync('ed25519')
        policy.principals[role]={role,publicKey:publicKey.export({format:'der',type:'spki'}).toString('base64')}
        fs.writeFileSync(join(dir,role),privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600})
      }
      fs.writeFileSync(trust,JSON.stringify(policy),{mode:0o600})
      const prepare=()=>run('sync',{policy:trust})
      const outcome=await callback({run,put,prepare,trace})
      return {...outcome,calls:trace.length,visible:cost(trace),trace}
    } finally { fs.rmSync(dir,{recursive:true,force:true}) }
  })
}
const cost=rows=>rows.reduce((n,r)=>n+r.request+r.response,0)

async function signed(run,id,operation,condition,requires=[],packet) {
  const task=packet ?? await run('task show',{id,limit:50})
  const site=operation ? task.sites.find(s=>s.preview===operation)?.site : 0
  assert.notEqual(site,undefined)
  const input={id,site,requires,condition,reason:'Fixture operation checked at the selected site'}
  const proposal=await run('claim propose',input,'analyst')
  const claim=proposal.receipt.ids[0]
  assert.equal((await run('review',{id:claim})).status,'pending')
  await run('claim approve',{id:claim,reason:'Independent role in a replay fixture'},'maintainer')
  return claim
}

async function route() {
  const policy=JSON.parse(fs.readFileSync(join(product,'../examples/market.semantic.json')))
  const entry='src/inventory/index.ts#reserve'
  policy.questions.find(q=>q.id==='orderStock').from=entry
  const market=await measure('market',policy,async ({run,prepare,trace})=>{
    await prepare()
    const lookup={entity:'stock',entry}
    assert.equal((await run('route',lookup)).pathTruth,'UNKNOWN')
    const call=await signed(run,'reserve','hold(sku, qty)','Valid input, receipt absent')
    const write=await signed(run,'debit','stock.set(sku, current - qty)','Enough stock')
    await signed(run,'orderStock',null,'New order with enough stock',[call,write])
    const before=trace.length
    const found=await run('search',{query:'同一订单重试',limit:1})
    const binding=await run('resolve',{query:'reserve',path:found.items[0].file})
    assert.equal(binding.status,'unique')
    const r=await run('route',{entity:'stock',entry:binding.items[0].id})
    assert.equal(r.pathTruth,'TRUE')
    assert.deepEqual(r.items[0].steps.map(e=>e.claim),[call,write])
    return {cold:'UNKNOWN',replay:'conditional-request',steps:2,reuse:cost(trace.slice(before))}
  })
  const rows={market}
  for (const [name,tree,query,entity,binding,entry] of [
    ['mixed','polyglot/mixed','预留纸箱','boxes','src/ledger/packaging.go#Boxes','src/packing/supply.go#Reserve'],
    ['warehouse',warehouse(),'预留批发商品','bulk','src/ledger/data.c#Bulk','src/inventory/api.cpp#ReserveBulk']
  ]) {
    const scope={schema:4,modules:{inventory:'src'},entities:{[entity]:{binding,owner:'inventory'}}}
    rows[name]=await measure(tree,scope,async({run,prepare})=>{
      const head=await prepare()
      const matches=await run('search',{query,limit:1})
      const r=await run('route',{entity,entry})
      assert.equal(r.pathTruth,'UNKNOWN')
      return {status:'missing',reason:r.gap,files:head.files,parsed:head.parsedFiles,searchMatches:matches.total}
    })
  }
  return rows
}

async function triage() {
  const rows={}
  for (const [name,tree,to] of [['warehouse',warehouse(),'src/inventory/web.js#Reserve'],['fanIn','polyglot/typescript',target]]) {
    const scope={schema:4,questions:[{id:'dynamic',from:file+'#Checkout',to,predicate:'call',
      context:'dispatch',question:'Which method can this keyed dispatch invoke?'}]}
    rows[name]=await measure(tree,scope,async({put,run,prepare,trace})=>{
      const web=name==='warehouse'
      if (!web) put(callers())
      put({[file]:web?dynamicSource.replace('api.ts','web.js'):dynamicSource})
      await prepare()
      const issues=await run('triage',{limit:1})
      const id=issues.items[0].id
      const task=await run('task show',{id})
      const inspect=cost(trace.slice(1))
      assert.equal(task.task.file,file)
      await signed(run,id,"inventory[op]('a',1)",'op equals Reserve',[],task)
      const resolve=cost(trace.slice(3))
      const graph=await run('graph',{kind:'call'})
      assert.equal(graph.edges.length,1)
      assert.equal(graph.edges[0].condition,'op equals Reserve')
      return {inspect,resolve,mode:'preassigned-question',coldDiscovery:'missing',reviewed:true}
    })
  }
  return rows
}

async function paging() {
  return measure('polyglot/typescript',{schema:4},async({run,put,prepare})=>{
    put(callers())
    const head=await prepare()
    assert.equal(head.parsedFiles,164)
    const args={target,candidates:true,limit:1}
    const first=await run('refs',args)
    assert.equal(first.total,20001)
    const check=(row,i)=>{
      const last=i===20000, group=Math.floor(i/125)
      assert.equal(row.status,'candidate')
      assert.equal(row.file,last?file:batchFile(group))
      assert.equal(row.from,row.file+'#'+(last?'Checkout':'batch'+group))
      assert.equal(row.to,target)
      assert.equal(row.kind,'call')
      assert.equal(row.line,last?4:i%125+3)
      assert.equal(row.column,last?10:3)
    }
    let offset=0,pages=0,count=0
    const begin=performance.now()
    do {
      const page=await run('refs',{...args,limit:30,offset})
      assert.equal(page.total,20001)
      assert.equal(page.offset,count)
      for (const row of page.items) check(row,count++)
      offset=page.nextOffset
      pages++
    } while (offset!==undefined)
    assert.equal(pages,667)
    assert.equal(count,20001)
    const position=await run('refs',{...args,offset:19999})
    check(position.items[0],19999)
    const jumps=[19999,0,129,127,1,128,255,20001,251,4095,16384,30]
    for (const i of jumps) {
      const page=await run('refs',{...args,offset:i,limit:7})
      assert.equal(page.items.length,Math.min(20001-i,7))
      page.items.forEach((row,j)=>check(row,i+j))
    }
    assert.equal((await run('refs',{target})).total,0)
    return {pages,count,jumps:jumps.length,first:tokens(first),position:tokens(position),
      elapsedMs:Math.round(performance.now()-begin),reviewed:0}
  })
}
console.log(JSON.stringify({route:await route(),triage:await triage(),paging:await paging()},null,2))
