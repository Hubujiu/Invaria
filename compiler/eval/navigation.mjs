import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import { navigatorFor } from '../query.mjs'
import { route } from '../route.mjs'
import { compile } from '../model.mjs'
import { review } from '../pr.mjs'
import { hash, json, snapshot } from '../snapshot.mjs'
import { updateIndex, openIndex } from '../text-index.mjs'
import { exercise } from '../../integrations/mcp/evaluate.mjs'
import { root } from './inputs.mjs'
import { api, base, helper, verifier } from './stock/cases.mjs'
import { tokens } from './interfaces.mjs'
import { warehouse } from '../test/warehouse.mjs'
import { navigationScale } from '../test/navigation-scale.mjs'
import { checkout, direct, uncertain } from '../test/fixture.mjs'

const target=api+'#reserve'
const query='同一订单重试'

async function measure(model,question,entity,id,work) {
  const nav=navigatorFor(model)
  const request={query:question,limit:1}
  const match=nav.find(request)
  const [first]=match.rows
  assert.equal(first.reason,'documentation')
  assert.equal(first.id,id)
  const [params]=first.routes
  assert.deepEqual(params,{entity,entry:id})
  const data=nav.route(params)
  assert(data.pathKnown && data.exit===0)
  const text=route(model,entity,id)
  const files=Object.keys(model.sources).length,routeFiles=new Set(data.sites.map(s=>s.file)).size
  const fullTokens=tokens(Object.entries(model.sources).map(([p,body])=>p+'\n'+body).join('\n'))
  const lookup=tokens(request)+tokens(match)
  const follow=tokens(params)+tokens(text)
  const file=path.join(work,entity+'-query.json')
  fs.writeFileSync(file,json(model))
  const pin=hash(fs.readFileSync(file))
  const mcp={}
  for(const compact of [false,true])await exercise({file,pin},compact,async({call,instructions,catalog})=>{
    const discovery=compact?await call('route',{query:question}):await call('find',request)
    if(compact)assert(discovery.text.split('\n')[1]?.includes(' → '+entity+' '+id))
    else assert.equal(JSON.parse(discovery.text).rows[0].id,id)
    const next=await call('route',params)
    if(compact)assert.equal(next.text,text)
    else assert.equal(JSON.parse(next.text).pathKnown,true)
    const tools=tokens(catalog)+tokens(instructions)
    const messages=tokens(discovery.request)+tokens(discovery.text)+tokens(next.request)+tokens(next.text)
    mcp[compact?'compact':'full']={tools,messages,first:messages+tools}
  })
  return {query:question,entity,id,files,routeFiles,fullTokens,lookup,follow,routeTokens:lookup+follow,mcp}
}

function indexControls(record,dir,good,edited) {
  const initial=updateIndex(good,dir)
  assert.deepEqual(initial,{files:12,reused:0,indexed:12,removed:0})
  const index=openIndex(good,dir)
  const literals=[query,'试','预占','STOCK','Map<str',"''",'🧰','?','../inventory','hold(', 'false','"x"','a\\b','🚀42']
  try {
    const slow=navigatorFor(good),fast=navigatorFor(good,{textIndex:index})
    for(const q of literals)for(const mode of ['find','search'])
      assert.deepEqual(fast[mode]({query:q}),slow[mode]({query:q}),q)
    const first=fast.search({query}).rows[0]
    assert.equal(first.file,api)
    assert.equal(first.line,4)
    assert.equal(first.column,10)
    record('navigation/fts-diff',{queries:literals.length*2,hit:[first.file,first.line,first.column]})
  } finally {index.close()}
  const repeat=updateIndex(good,dir)
  assert.deepEqual(repeat,{...initial,indexed:0,reused:12})
  assert.throws(()=>openIndex(edited,dir),/Stale text index/)
  record('navigation/fts-stale',{rejected:true})
  const changed=updateIndex(edited,dir)
  assert.deepEqual(changed,{...initial,indexed:1,reused:11})
  record('navigation/fts-update',{initial,repeat,changed})
  const database=fs.readdirSync(dir).find(f=>f.endsWith('.sqlite'))
  fs.appendFileSync(path.join(dir,database),'tamper')
  assert.throws(()=>openIndex(edited,dir),/Corrupted local text index/)
  record('navigation/fts-corrupt',{rejected:true})
}

function readerControls(record,work) {
  const result=JSON.parse(execFileSync(process.execPath,['--max-old-space-size=96','compiler/test/search-memory.mjs'],
    {cwd:root,timeout:30000,encoding:'utf8'}))
  record('navigation/bounded-memory',result.dense)
  record('navigation/large-page',result.paging)
  const dir=path.join(work,'incremental')
  const old='src/catalog/old.ts',file='src/catalog/new.ts'
  const body="export const title='🛒盘点条目'\r\n// 北区一号库\r\n// 盘点条目\n"
  const version=f=>compile({...base,sources:{...base.sources,[f]:body}})
  const a=version(old),b=version(file)
  assert.equal(a.diagnostics.length+b.diagnostics.length,0)
  updateIndex(a,dir)
  const previous=openIndex(a,dir)
  try {
    const counts=updateIndex(b,dir)
    const current=openIndex(b,dir)
    try {
      const nav=navigatorFor(b,{textIndex:current}),slow=navigatorFor(b)
      const q={module:'catalog',query:'盘点条目',limit:1,includeSource:false}
      const first=nav.search(q),last=nav.search({...q,offset:first.next})
      assert.deepEqual(first,slow.search(q))
      assert.deepEqual(last,slow.search({...q,offset:first.next}))
      assert.equal(last.next,undefined)
      const rows=[...first.rows,...last.rows].map(h=>[h.file,h.line,h.column])
      record('navigation/fts-unicode',{rows,total:first.total})
      const pinned=navigatorFor(a,{textIndex:previous}).search(q)
      record('navigation/fts-rename',{counts,prior:pinned.rows[0].file,current:first.rows[0].file})
    }finally{current.close()}
  }finally{previous.close()}
}

function referenceControls(models,record) {
  const changed=body=>navigatorFor(review(base,{...base,sources:{...base.sources,[checkout]:body}}))
  const nav=changed(direct), arg={target:'stock',module:'orders'}
  const page=nav.refs({...arg,limit:1})
  assert.equal(page.next,1)
  const last=nav.refs({...arg,limit:1,offset:page.next})
  assert.equal(last.next,undefined)
  const uses=page.rows.concat(last.rows)
  assert.deepEqual(uses,nav.refs(arg).rows)
  assert.deepEqual(uses,nav.refs({...arg,target:'src/ledger/index.ts'}).rows)
  const ids=nav.findings({entity:'stock'}).rows.map(s=>s.id)
  assert.equal(ids.length,1)
  assert.deepEqual(uses[1].findings,ids)
  const out=nav.refs({target:checkout+'#checkout',direction:'out',module:'ledger'})
  assert.deepEqual(out.rows,uses.map(r=>({...r,peer:'ledger'})))
  const sites=v=>v.map(r=>[r.kind,r.line,r.column,r.findings?.length??0])
  record('navigation/graph-refs',{total:page.total,sites:sites(uses),reverse:out.total,exit:page.exit})
  const unknown=changed(uncertain)
  const dynamic=unknown.refs({...arg,kind:'unknown'})
  record('navigation/graph-unknown',{sites:sites(dynamic.rows),writes:unknown.refs({...arg,kind:'write'}).total,exit:dynamic.exit})
  const products='src/catalog/products.ts'
  const [reference]=nav.refs({target:products,direction:'out',kind:'reference'}).rows
  assert.deepEqual(nav.refs({target:reference.to,kind:'reference'}).rows,[reference])
  record('navigation/graph-address',{context:reference.context,sites:sites([reference]),
    calls:nav.refs({target:reference.to,kind:'call'}).total})
  const dispatch=navigatorFor(models.possible)
  const candidates=['Hold','Reserve'].map(name=>dispatch.refs({
    target:'src/inventory/Api.java#'+name,module:'orders',kind:'call'
  }).total)
  record('navigation/graph-candidates',{candidates,possible:dispatch.impact({target:'stock',possible:true}).total})
}

function graphControls(models,record) {
  const nav=navigatorFor(models.helper)
  const change=nav.changes()
  assert.deepEqual(change.tests,[{contract:'retry',test:verifier,state:'failed'}])
  assert.deepEqual(change.required,['retry'])
  assert.deepEqual(change.rows.map(s=>s.before),[0,1,2,2,3])
  assert.equal(change.rows[0].file,helper)
  const trace=nav.trace({start:'src/orders/checkout.ts#checkout',end:'stock'})
  assert.deepEqual(trace.rows.map(s=>s.kind),['call','call','write'])
  assert.equal(trace.rows[0].to,target)
  record('navigation/graph',{changed:helper,reachable:change.total,affected:change.tests,confirmed:trace.rows.length})
  const ambiguous=navigatorFor(models.possible)
  const arg={target:'stock'}
  const certain=ambiguous.impact(arg),possibilities=ambiguous.impact({...arg,possible:true})
  assert.equal(certain.possibleSites,1)
  assert(certain.rows.every(s=>!s.from.startsWith('src/orders/Checkout.java')))
  assert.equal(possibilities.total,1)
  const [possible]=possibilities.rows
  assert.equal(possible.line,9)
  assert.deepEqual(possible.targets,['src/inventory/Api.java#Hold','src/inventory/Api.java#Reserve'])
  record('navigation/graph-possible',{certain:certain.total,possible:possibilities.total,targets:possible.targets})
  const file='src/catalog/promo.ts'
  const expanded={...base,sources:{...base.sources,[file]:"import { stock } from '../ledger/index.ts'\nexport const available=stock.has('tea')"}}
  for(const [id,from,to,expected] of [['graph-delete',expanded,base,'removed'],['graph-new',base,expanded,'added']]){
    const delta=navigatorFor(review(from,to)).changes()
    assert.deepEqual(delta.entities,['stock'])
    assert.equal(delta.rows[0].change,expected)
    assert.equal(delta.rows[0].file,file)
    record('navigation/'+id,{file,change:expected,entities:delta.entities})
  }
}

export async function navigation(models,record,work) {
  const nav=navigatorFor(models.public)
  const intent='数量冲突应拒绝'
  const [first]=navigatorFor(models.good).find({query:intent}).rows
  assert.equal(first?.test,verifier)
  assert.equal(first.reason,'intent')
  assert.equal(first.target,target)
  record('navigation/contract-intent',{query:intent,target:first.target,verifier})
  const absent='积分折抵规则'
  assert.equal(nav.find({query:absent}).total,0)
  assert.equal(nav.search({query:absent}).total,0)
  record('navigation/zero-hits',{query:absent,total:0})
  const phrase='取消时凭预占记录退回'
  assert.equal(nav.find({query:phrase}).rows[0]?.reason,'guide')
  const changed=compile({...base,sources:{...base.sources,[api]:base.sources[api]+'\n// drift\n'}})
  assert.equal(changed.modules.find(m=>m.id==='inventory').note.state,'stale')
  assert.equal(navigatorFor(changed).find({query:phrase}).total,0)
  record('navigation/stale-guide',{query:phrase,before:1,after:0})
  indexControls(record,path.join(work,'fts'),models.public,changed)
  readerControls(record,work)
  referenceControls(models,record)
  record('navigation/ref-pages',navigationScale())
  graphControls(models,record)
  record('navigation/documentation',await measure(models.public,query,'stock',target,work))
  const mixed=compile(snapshot(path.join(root,'examples/polyglot/mixed')))
  const duplicates=navigatorFor(mixed).find({query:'Reserve'}).rows.filter(s=>s.id.endsWith('#Reserve'))
  assert.deepEqual(duplicates.map(s=>s.routes[0].entity).sort(),['boxes','stock'])
  record('navigation/ambiguous',{query:'Reserve',entries:duplicates.map(s=>s.id)})
  record('navigation/mixed',await measure(mixed,'预留纸箱','boxes','src/packing/supply.go#Reserve',work))
  const dir=path.join(work,'warehouse')
  warehouse(dir)
  const big=compile(snapshot(dir))
  assert.equal(big.entities.length,13)
  assert.equal(Object.keys(big.sources).length,50)
  assert.equal(big.facts.adapters.length,14)
  record('navigation/warehouse',await measure(big,'预留批发商品','bulk','src/inventory/api.cpp#ReserveBulk',work))
}
