import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { encode } from 'gpt-tokenizer/encoding/o200k_base'
import { exercise } from '../../integrations/mcp/evaluate.mjs'
import { root } from './inputs.mjs'
import { repository, catalog, checkout, direct, readWrite, relax } from '../test/fixture.mjs'
import { api, base } from './stock/cases.mjs'
import { sameMembers } from './oracle.mjs'
import { hash } from '../snapshot.mjs'
import { readModel, release } from '../verdict.mjs'
import { navigatorFor } from '../query.mjs'
import { route } from '../route.mjs'

export const tokens=v=>encode(typeof v==='string'?v:JSON.stringify(v)).length
const value=v=>JSON.parse(JSON.stringify(v))
const query='同一订单重试'
const start='src/orders/checkout.ts#checkout'
const end='stock'
const entry=api+'#reserve'

function queries(id){
  return {
    find:[{query},[query],r=>assert.equal(r.rows[0].id,entry)],
    search:[{query,includeSource:false},[query,'--locations'],r=>{
      assert.deepEqual(r.rows,[{file:api,line:4,column:10,module:'inventory'}])
    }],
    refs:[{target:end,module:'catalog',kind:'write'},[end,'--module','catalog','--kind','write'],r=>{
      assert.equal(r.total,1)
      assert.deepEqual(r.rows.map(s=>[s.kind,s.file,s.line,s.method,s.findings]),[['write',catalog,6,'set',[id]]])
      assert.equal(r.owner,'inventory')
    }],
    route:[{entity:end,entry:'reserve'},[end,'reserve','--format','json'],r=>{
      assert.equal(r.owner,'inventory')
      assert.equal(r.sites.at(-1).file,'src/inventory/balance.ts')
    }],
    deps:[{module:'orders'},['orders'],r=>assert(r.rows.some(d=>d.to==='inventory' && d.kinds.includes('import')))],
    trace:[{start,end},[start,end],r=>assert.deepEqual(r.rows.map(s=>s.kind),['call','call','write'])],
    changes:[{},[],r=>assert.deepEqual(r.rows.map(s=>s.change),['modified','dependent'])],
    coverage:[{},[],r=>assert.equal(r.rows[0].violations,1)],
    impact:[{target:end},[end],r=>assert(r.rows.some(c=>c.from===start))],
    findings:[{},[],r=>assert.equal(r.rows[0].rule,'OWNER_WRITE')],
    explain:[{id},[id],r=>assert.equal(r.classification,'violation')],
    read:[{file:catalog,line:6,lines:1},[catalog,'6','--lines','1'],r=>assert.equal(r.source.trim(),'stock.set(sku, 0)')]
  }
}

export async function interfaces(manifest,record,work) {
  const dir=path.join(work,'market'),out=path.join(work,'pr'),map=path.join(work,'map')
  const {commit}=repository(dir)
  const before=commit('good')
  const checked=new Set()
  function cli(command,args=[],exit=0) {
    const {stdout,stderr,status}=spawnSync(process.execPath,[path.join(root,'compiler/cli.mjs'),command,...args],
      {cwd:dir,encoding:'utf8',timeout:60000,maxBuffer:8*1024*1024})
    assert.equal(status,exit,command+' '+(stderr||stdout).slice(0,300))
    assert.equal(exit===2?stdout:stderr,'')
    const data=JSON.parse(exit===2?stderr:stdout)
    if(!checked.has(command)) {
      checked.add(command)
      record('cli/'+command,{command,exit})
    }
    return data
  }

  const {commands,adapters,mcpTools,compactTools}=manifest.capabilities
  sameMembers('CLI languages',cli('languages').map(a=>a.id),Object.keys(adapters))
  assert.equal(cli('doctor',['--root',dir]).status,'ready')
  assert(cli('scan').symbols.some(s=>s.id===entry))
  assert.deepEqual(cli('draft'),JSON.parse(base.policy))
  assert.equal(cli('contracts').entries[0].signature,'(id: string, sku: string, qty: number): boolean')
  assert(cli('notes').every(m=>m.state==='current'))
  assert.equal(cli('check').compiler,release)
  const head=commit('direct',{[catalog]:readWrite})
  const pr=cli('pr',['--base',before,'--head',head,'--out',out],1)
  assert.equal(pr.pr.added.length,1)
  assert.equal(pr.diagnostics[0].file,catalog)
  const report=cli('verify',[out,'--sha256',hash(fs.readFileSync(path.join(out,'manifest.json')))],1)
  const file=path.join(out,'model.json'),pin=report.sha256['model.json'],index=path.join(work,'fts-interface')
  const args=['--model',file,'--sha256',pin]
  assert.deepEqual(cli('map',[...args,'--out',map],1),pr)
  assert.deepEqual(fs.readFileSync(path.join(out,'index.html')),fs.readFileSync(path.join(map,'index.html')))
  assert.equal(cli('index',[...args,'--index',index],1).indexed,12)
  // The external control is optional. The mandatory offline suite exercises
  // rejection before any external executable is resolved.
  assert.match(cli('reference',['stock','absent',...args],2).message,/Missing or ambiguous entry/)

  const model=readModel(file,pin),nav=navigatorFor(model)
  const probes=queries(pr.pr.added[0])
  const reference={}
  for(const [key,[params,argv,check]] of Object.entries(probes)){
    const extra=['find','search'].includes(key)?['--index',index]:[]
    const expected=value(nav[key](params))
    const response=cli(key,[...argv,...args,...extra],1)
    assert.equal(response.exit,1)
    check(response)
    if(key==='route')delete expected.revision
    assert.deepEqual(response,expected,key+' CLI vs navigator')
    reference[key]=value(nav[key](params))
  }
  sameMembers('executed commands',[...checked],commands)
  const modelInfo={file,pin,index}
  await exercise(modelInfo,false,async({names,call})=>{
    sameMembers('SDK catalog',names,mcpTools.map(t=>'invaria_'+t))
    for(const [key,[params]] of Object.entries(probes)) {
      const {request,text}=await call(key,params)
      assert.deepEqual(JSON.parse(text),reference[key],key+' SDK vs navigator')
      record('mcp/'+key,{tool:request.name,exit:1})
    }
  })
  await exercise(modelInfo,true,async({names,call,catalog,instructions})=>{
    sameMembers('compact SDK catalog',names,compactTools.map(t=>'invaria_'+t))
    const search=await call('route',{query})
    assert.match(search.text,/^BLOCKED\nfunction src\/inventory\/index\.ts#reserve:5 → stock /)
    record('navigation/compact-discovery',{query,first:entry,exit:1})
    const next=await call('route',{entity:'stock',entry})
    assert.equal(next.text,route(model,'stock',entry))
    assert.match(next.text,/BLOCKED/)
    record('navigation/compact-route',{exit:1,catalog:tokens(catalog),instructions:tokens(instructions),
      calls:tokens(search.request)+tokens(next.request),responses:tokens(search.text)+tokens(next.text)})
  })
  const blocked=commit('retained',{[checkout]:direct,[catalog]:base.sources[catalog]})
  const edit=commit('proposal',{'invaria.json':relax(base.policy)})
  const proposal=path.join(work,'policy-review')
  const reviewed=cli('pr',['--base',blocked,'--head',edit,'--out',proposal],1)
  const pathToModel=path.join(proposal,'model.json')
  const pinProposal=hash(fs.readFileSync(pathToModel))
  const first=cli('changes',['--policy','--limit','1','--model',pathToModel,'--sha256',pinProposal],1)
  assert.equal(first.next,1)
  assert.deepEqual(first.examples,reviewed.pr.retained)
  await exercise({file:pathToModel,pin:pinProposal},false,async({call})=>{
    const page=async offset=>JSON.parse((await call('changes',{policy:true,limit:1,offset})).text)
    assert.deepEqual(await page(0),first)
    const second=await page(first.next)
    assert.equal(second.next,undefined)
    record('navigation/policy-sdk',{exit:second.exit,retained:second.baselineOnly,review:second.requiresApproval,
      roots:[...first.rows,...second.rows].map(r=>[r.subject,r.before,r.after])})
  })
}
