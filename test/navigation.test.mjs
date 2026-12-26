import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import fs from 'node:fs'
import { closure } from './closure.mjs'
import { workspace } from './workspace.mjs'
import { run } from './helpers.mjs'

test('P01 resolve cannot silently pick a first page, partial path, same name or ambiguous duplicate',async t=>{
  const w=workspace(t,{
    'one/x.ts':'export class Store { save() {} }',
    'two/y.ts':'export class Queue { save() {} }',
    'two/z.py':'def repeated(): pass\ndef repeated(): pass\n'
  })
  w.pin({schema:4,modules:{store:'one',queue:'two'}})
  const {view}=await w.call('sync',{policy:w.policy})
  const generic=await w.call('resolve',{query:'save',view,limit:1})
  assert.equal(generic.status,'ambiguous')
  assert.equal(generic.total,2)
  assert.equal(generic.nextOffset,1)
  const exact=await w.call('resolve',{query:'one/x.ts#Store.save'})
  assert.equal(exact.status,'unique')
  for (const opts of [{owner:'Store'},{path:'one'},{module:'store'}]) {
    const r=await w.call('resolve',{query:'save',...opts})
    assert.equal(r.status,'unique')
    assert.deepEqual(r.items,exact.items)
  }
  assert.equal((await w.call('resolve',{query:'repeated'})).status,'ambiguous')
  assert.equal((await w.call('resolve',{query:'missing'})).status,'unknown')
  const route=await w.call('route',{entity:'save'})
  assert.equal(route.gap,'missing-or-ambiguous-endpoint')
  assert.equal((await w.call('refs',{target:'repeated'})).gap,route.gap)
  assert.deepEqual((await w.call('resolve',{query:'symbol:'+exact.items[0].id})).items,exact.items)
})

test('P02 a route preserves conditional proof order and never concatenates unreviewed hops',async t=>{
  const w=await closure(t)
  const input={entity:'stock',entry:w.from,context:'order'}
  const {items,coverage,pathTruth}=await w.call('route',input)
  assert.equal(pathTruth,'TRUE')
  assert.equal(coverage,'open')
  assert.equal(items[0].knowledge,w.ids[2])
  assert.deepEqual(items[0].steps.map(e=>e.claim),w.ids.slice(0,2))
  assert.deepEqual(items[0].assumptions.map(e=>e.id),[w.ids[2],...w.ids.slice(0,2)])
  assert.equal((await w.call('route',{entity:'stock'})).total,2)
  for (const extra of [{context:'other'},{effect:'read'},{entry:'unresolved'}]) {
    assert.equal((await w.call('route',{...input,...extra})).pathTruth,'UNKNOWN')
  }
  assert.equal((await w.call('refs',{target:'stock'})).items[0].status,'reviewed')
  const target='src/app/service.js#save'
  const refs=await w.call('refs',{target,candidates:true})
  assert.equal(refs.total,1)
  assert.equal(refs.items[0].claim,w.ids[0])
  await w.vote('claim revoke',w.owner,'cancel',{id:w.ids[2],reason:'Composition unconfirmed'})
  const r=await w.call('route',input)
  assert.equal(r.pathTruth,'UNKNOWN')
  assert.equal(r.gap,'no-reviewed-path')
  assert.equal((await w.call('graph',{from:items[0].from,to:items[0].to})).pathTruth,'UNKNOWN')
  assert.equal((await w.call('graph',{kind:'call'})).total,1)
})

test('A05 candidate pages include shadowed names without promoting them',async t=>{
  const w=workspace(t,{
    'service.ts':'export function send(x:number){ return x }',
    'client.ts':"import {send} from './service'\nexport function use(){ send(1); sendMore() }\nfunction shadow(send: Function) { send (3) }"
  })
  const target='service.ts#send'
  const {view}=await w.call('sync')
  assert.deepEqual((await w.call('refs',{target})).items,[])
  const first=await w.call('refs',{target,view,limit:1,candidates:true})
  assert.deepEqual([first.total,first.nextOffset,first.items[0].from],[2,1,'client.ts#use'])
  const next={target,offset:1,candidates:true,limit:1}
  await assert.rejects(w.call('refs',next),{code:'VIEW_REQUIRED'})
  const second=await w.call('refs',{...next,view})
  const row=second.items[0]
  assert.deepEqual([row.status,row.from,row.line],['candidate','client.ts#shadow',3])
  assert.equal((await w.call('graph',{kind:'call'})).total,0)
  assert.equal((await w.call('refs',{target:'service.ts'})).items[0].status,'static')
  await assert.rejects(w.call('refs',{target:'service.ts',candidates:true}),{code:'INVALID_INPUT'})
  w.put('client.ts','')
  await w.call('sync')
  await assert.rejects(w.call('refs',{...next,view}),{code:'VIEW_CHANGED'})
})

test('E06 policy preview has no authority and triage identifies exact failure evidence',async t=>{
  const w=await closure(t)
  const validation=run(['src/cli.mjs','policy','validate','--policy',w.policy,'--root',w.root])
  assert.equal(validation.status,0,validation.stderr)
  const current=JSON.parse(validation.stdout)
  const def=await w.call('policy show')
  assert.equal(def.policyHash,current.policyHash)
  assert.deepEqual(def.definition,current.definition)
  assert(!JSON.stringify(def).includes('publicKey'))
  const other=join(w.dir,'other.json')
  fs.writeFileSync(other,JSON.stringify({...w.trust,principals:{},rules:[]}),{mode:0o600})
  const diff=run(['src/cli.mjs','policy','diff','--policy',w.policy,'--against',other,'--root',w.root])
  assert.equal(diff.status,0,diff.stderr)
  const result=JSON.parse(diff.stdout)
  assert(result.invalidatesCurrentClaims)
  assert.deepEqual(result.changes.map(c=>c.field),['rules','principals'])
  const todo=await w.call('triage',{view:w.view})
  assert.equal(todo.gate,'FALSE')
  assert.equal(todo.issues[0].first.claim,w.ids[1])
  assert.equal((await w.call('status')).view,w.view)
})

test('P01 a reviewed overload address never rebinds to the next same-name declaration',async t=>{
  const file='lib/orders.ts', to=file+'#balance'
  const signature='export function store(key:string):void;\n'
  const body='export function store(key:string){ balance.set(key,1) }\nexport const balance = new Map()'
  const w=workspace(t,{[file]:signature+body})
  const principals={}
  const analyst=w.issue('proposer','analyst',principals)
  const reviewer=w.issue('approver','maintainer',principals)
  w.pin({schema:4,principals,modules:{orders:'lib'}})
  let {view}=await w.call('sync',{policy:w.policy})
  let count=0
  const act=async(name,key,args)=>{
    const response=await w.call(name,{key,...args,request:'event-'+(++count),'expect-view':view})
    view=response.view
    return response.receipt
  }
  const original=await w.call('resolve',{query:'store',signatures:true})
  assert.equal(original.status,'ambiguous')
  assert.deepEqual(original.items.map(s=>s.hasBody),[false,true])
  assert.equal(original.items[1].signature,'function store(key:string)')
  const chosen=await w.call('resolve',{query:'store',implementation:true})
  assert.equal(chosen.status,'unique')
  const {locator:from,id}=chosen.items[0]
  assert.equal(from,file+'#store@'+id)
  assert.deepEqual((await w.call('resolve',{query:id})).items,chosen.items)
  const task={from,to,predicate:'write',context:'save',question:'Which key is written?'}
  for (const unresolved of [file+'#store',file+'#balance@'+id]) {
    await assert.rejects(act('task open',analyst,{...task,from:unresolved}),{code:'UNRESOLVED_BINDING'})
  }
  const q=await act('task open',analyst,task)
  const claim=await act('claim propose',analyst,{id:q.key,site:1,condition:'If called',reason:'set on the map'})
  await act('claim approve',reviewer,{id:claim.ids[0],reason:'Matched the implementation and key'})
  const route=()=>w.call('route',{entry:from,entity:to})
  assert.equal((await route()).pathTruth,'TRUE')
  w.put(file,body)
  assert.equal((await w.call('sync')).stale,1)
  assert.equal((await w.call('resolve',{query:from})).status,'unknown')
  assert.equal((await route()).pathTruth,'UNKNOWN')
  w.put(file,signature+body)
  await w.call('sync')
  assert.equal((await w.call('resolve',{query:from})).status,'unique')
  assert.equal((await route()).pathTruth,'UNKNOWN')
})

test('P01 same-name Python accessors have different signed addresses and duplicate syntax stays ambiguous',async t=>{
  const w=workspace(t,{'lib.py':[
    'class Item:', '    @property','    def value(self): return self._v',
    '    @value.setter','    def value(self, v): self._v = v',
    'def repeat(): pass','def repeat(): pass','def check('+ 'a'.repeat(600) + '): pass'
  ].join('\n')})
  const options={query:'value',owner:'Item',implementation:true,signatures:true}
  const r=await w.call('resolve',options)
  assert.equal(r.status,'ambiguous')
  assert.equal(new Set(r.items.map(i=>i.locator)).size,2)
  assert.match(r.items[1].signature,/self, v/)
  for (const item of r.items) {
    const row=await w.call('resolve',{query:item.locator})
    assert.equal(row.status,'unique')
    assert.equal(row.items[0].id,item.id)
  }
  const duplicate=await w.call('resolve',{query:'repeat',implementation:true})
  assert.equal(duplicate.status,'ambiguous')
  assert(duplicate.items.every(r=>!r.id && r.ambiguous))
  const long=(await w.call('resolve',{query:'check',signatures:true})).items[0]
  assert(long.truncated)
  assert.equal(long.signature.length,512)
})
