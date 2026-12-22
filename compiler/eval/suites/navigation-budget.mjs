import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { encode } from 'gpt-tokenizer/encoding/o200k_base'
import { fixture,repo } from '../../test/helpers.mjs'
import { bus } from '../../commands/index.mjs'
import { snapshot } from '../../core/snapshot.mjs'
import { batchFile,callers,warehouse } from '../corpus.mjs'
import { dynamicSource } from './resolution-loop.mjs'

const request = root => (name,args={})=>bus.dispatch(name,args,{root})
const tokens = value=>encode(typeof value==='string'?value:JSON.stringify(value)).length
const full = root=>tokens(Object.entries(snapshot(root).sources).map(([f,t])=>f+'\n'+t).join('\n'))
const routeMeasure = (files,query,entity) => fixture(files,async root=>{
  const run = request(root)
  const summary = await run('sync',{initFromRepo:true})
  assert.notEqual(summary.verdict,'blocked',JSON.stringify((await run('findings',{action:'block'})).items))
  const lookup = {query,limit:1}
  const found = await run('find',lookup)
  const next = found.items[0]?.routes?.find(r=>r.entity===entity)
  assert(next,JSON.stringify(found))
  const route = await run('route',next)
  assert(route.connected)
  assert.equal(route.items.at(-1).kind,'write')
  const cost = tokens(lookup)+tokens(found)+tokens(next)+tokens(route)
  const source = full(root)
  return {files:summary.builds[0].stats.parsedFiles,cost,source,ratio:cost/source}
})

export const cases = {
  async route() {
    const metrics = {}
    for (const [name,files,query,entity] of [
      ['market','market','同一订单重试','stock'],['mixed','polyglot/mixed','预留纸箱','boxes'],
      ['warehouse',warehouse(),'预留批发商品','bulk']]) metrics[name] = await routeMeasure(files,query,entity)
    return {metrics,actual:{files:Object.values(metrics).map(row=>row.files)},
      overBudget:metrics.market.ratio>.25 || metrics.mixed.ratio>.42 || metrics.warehouse.ratio>.10}
  },
  paging:()=>fixture('polyglot/typescript',async (root,put)=>{
    put(callers())
    const run = request(root)
    const summary = await run('sync',{initFromRepo:true})
    assert.equal(summary.verdict,'pass')
    assert.equal(summary.builds[0].stats.parsedFiles,164)
    const target = 'src/inventory/api.ts#Reserve'
    const path = await run('route',{entity:'stock',includeSource:false})
    assert.equal(path.externalSites,20_001)
    assert.equal(path.incoming.length,1)
    assert.equal(path.incoming[0].file,batchFile(0))
    assert(!Object.hasOwn(path.incoming[0],'source'))
    const check = (row,i)=>{
      const last = i===20_000, group = Math.floor(i/125)
      assert.equal(row.file,last?'src/orders/checkout.ts':batchFile(group))
      assert.equal(row.from,row.file+'#'+(last?'Checkout':'batch'+group))
      assert.equal(row.to,target)
      assert.equal(row.kind,'call')
      assert.equal(row.line,last?4:i%125+3)
      assert.equal(row.column,last?10:3)
    }
    const first = await run('refs',{target,limit:1})
    let offset=0,pages=0,count=0
    const start = performance.now()
    do {
      const result = await run('refs',{target,offset,limit:30})
      assert.equal(result.total,20_001)
      assert.equal(result.offset,count)
      for (const row of result.items) check(row,count++)
      offset=result.nextOffset
      pages++
    } while (offset!==undefined)
    assert.equal(count,20_001)
    assert.equal(pages,667)
    const walkMs = performance.now()-start
    const position = await run('refs',{target,offset:19_999,limit:1,generationId:first.generationId})
    check(position.items[0],19_999)
    const jumps = [19_999,0,129,127,1,128,255,20_001,251,4095,16384,30]
    for (const i of jumps) {
      const {items} = await run('refs',{target,offset:i,limit:7})
      assert.equal(items.length,Math.min(20_001-i,7))
      items.forEach((r,j)=>check(r,i+j))
    }
    const route = await run('route',{entity:'stock',caller:batchFile(159),includeSource:false})
    assert.equal(route.incoming[0].line,3)
    assert.equal((await run('impact',{target,depth:1})).total,161)
    const firstTokens = tokens(first), positionTokens = tokens(position)
    return {actual:{count,pages,jumps:jumps.length},metrics:{firstTokens,positionTokens,routeTokens:tokens(route),walkMs},
      overBudget:firstTokens>120 || positionTokens>95}
  }),
  'dense-text'() {
    const script = path.join(repo,'compiler/eval/search-memory.mjs')
    const data = execFileSync(process.execPath,['--max-old-space-size=96',script],{timeout:30000,encoding:'utf8'})
    return {actual:JSON.parse(data)}
  },
  async triage() {
    const metrics = []
    for (const [sample,files] of [['warehouse',warehouse()],['fan-in','polyglot/typescript']]) {
      await fixture(files,async (root,put)=>{
        if (sample==='fan-in') put(callers())
        const run = request(root)
        const file = 'src/orders/checkout.ts'
        const code = sample==='fan-in'?dynamicSource:dynamicSource.replace('api.ts','web.js')
        put({[file]:code})
        const synced = await run('sync',{initFromRepo:true})
        const filter = {scope:'CRITICAL_PROTECTED',status:'pending',limit:1}
        const result = await run('uncertainties',filter)
        const {id} = result.items[0]
        const info = await run('uncertainty inspect',{id})
        assert.equal(info.uncertainty.site.file,file)
        const data = {id,to:info.boundary.entities[0].public[0],actor:'ai',rationale:'Reviewed call site',generationId:info.generationId}
        const resolved = await run('uncertainty resolve',data)
        assert.equal(resolved.change.after,'resolved')
        metrics.push({sample,files:synced.builds[0].stats.parsedFiles,source:full(root),
          inspect:tokens(filter)+tokens(result)+tokens({id})+tokens(info),resolve:tokens(data)+tokens(resolved)})
      })
    }
    return {actual:metrics.map(m=>m.files),metrics,overBudget:metrics.some(m=>m.inspect>450||m.resolve>250)}
  }
}
