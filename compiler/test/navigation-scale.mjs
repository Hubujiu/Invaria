// A cold compiler and a pinned long-lived reader are different workloads.
// Export only deterministic evidence. Standalone timings are observational.
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import {encode} from 'gpt-tokenizer/encoding/o200k_base'
import {root} from './fixture.mjs'
import {snapshot} from '../snapshot.mjs'
import {compile} from '../model.mjs'
import {navigatorFor} from '../query.mjs'
import {route} from '../route.mjs'

const batches=160,repetitions=125,sites=batches*repetitions+1
const target='src/inventory/api.ts#Reserve'
const filename=i=>'src/orders/batch'+String(i).padStart(3,'0')+'.ts'

function corpus(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-navigation-'))
  try {
    fs.cpSync(path.join(root,'examples/polyglot/typescript'),dir,{recursive:true})
    for(let i=0;i<batches;i++) {
      fs.writeFileSync(path.join(dir,filename(i)),
        "import {Reserve} from '../inventory/api.ts'\nexport function batch"+i+"(){\n"+
        "  Reserve('tea',1)\n".repeat(repetitions)+"}\n")
    }
    return snapshot(dir)
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
}

function check(row,index) {
  const last=index===sites-1,group=Math.floor(index/repetitions)
  assert.equal(row.file,last?'src/orders/checkout.ts':filename(group))
  assert.equal(row.from,row.file+'#'+(last?'Checkout':'batch'+group))
  assert.equal(row.to,target)
  assert.equal(row.kind,'call')
  assert.equal(row.line,last?4:index%repetitions+3)
  assert.equal(row.column,last?10:3)
  assert(!('source' in row))
}

function walk(nav){
  let offset=0,pages=0,count=0
  do {
    const page=nav.refs({target,offset,limit:30})
    assert.equal(page.total,sites)
    assert.equal(page.offset,count)
    for(const row of page.rows)check(row,count++)
    pages++
    offset=page.next
  }while(offset!==undefined)
  assert.equal(count,sites)
  assert.equal(pages,Math.ceil(sites/30))
  return pages
}

export function navigationScale(timings){
  const model=compile(corpus())
  assert.deepEqual(model.diagnostics,[])
  const nav=navigatorFor(model)
  const first=nav.refs({target,limit:1})
  const firstTokens=encode(JSON.stringify(first)).length
  const pages=walk(nav)
  const jumps=[sites-2,0,129,127,1,128,255,sites,251,4095,16384,30]
  for(const offset of jumps){
    const {rows}=nav.refs({target,offset,limit:7})
    assert.equal(rows.length,Math.min(sites-offset,7))
    rows.forEach((r,i)=>check(r,offset+i))
  }
  if(timings){
    for(let run=0;run<3;run++){
      const start=performance.now()
      walk(nav)
      timings.push(Math.round(performance.now()-start))
    }
  }
  const caller=filename(batches-1)
  const selected=nav.route({entity:'stock',entry:'Reserve',includeSource:false,caller})
  assert.equal(selected.sites[0].file,caller)
  assert.equal(selected.sites[0].line,3)
  assert.equal(selected.externalSites,sites)
  assert.deepEqual(nav.route({entity:'stock',entry:'Reserve',includeSource:false,caller:caller+'#batch'+(batches-1)}),selected)
  assert.throws(()=>nav.route({entity:'stock',entry:'Reserve',caller:'src/inventory/api.ts#Hold'}),/external caller/)
  assert.equal(selected.sites.at(-1).line,11)
  const routeFiles=new Set(selected.sites.map(s=>s.file)).size
  const callers=nav.impact({target,depth:1}).total
  assert.equal(callers,batches+1)
  const source=Object.entries(model.sources).map(([p,body])=>p+'\n'+body).join('\n')
  const tokens=encode(source).length
  const locationTokens=encode(route(model,'stock','Reserve',caller,false)).length
  const files=Object.keys(model.sources).length
  assert(routeFiles===2 && files===batches+4)
  assert(Math.max(locationTokens,firstTokens)*100<tokens)
  const [last]=nav.refs({target,offset:sites-1}).rows
  return {files,callers,sites,pages,jumps:jumps.length,first:[first.rows[0].file,first.rows[0].line],
    last:[last.file,last.line],
    fullTokens:tokens,firstTokens,routeFiles,locationTokens}
}
if(import.meta.main){
  const walkMs=[]
  console.log(JSON.stringify({results:navigationScale(walkMs),walkMs,node:process.version},null,2))
}
