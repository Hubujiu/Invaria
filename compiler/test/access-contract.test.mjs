import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {checkContract} from '../core/access-contract.mjs'
import {effects} from '../model/navigation.mjs'
import {load,offline} from '../eval/browser.mjs'
import {fixture} from './helpers.mjs'

const rationale='Verified the result and the change on this particular receiver.'
const invalid={code:'INVALID_RESOLUTION'}
const file='src/queue.ts', entry=file+'#take', binding=file+'#items'
const code=`export const items=[1]
export function take(){return items.pop()}
export function ignore(){items.pop()}
export function discard(){void items.pop()}
export function condition(p){p ? items.pop() : items.pop()}`

test('a consumed return, a write and a review remain distinct through staleness and reanalysis',()=>fixture({
  [file]:code
},async(root,put)=>{
  const roles=[]
  const analysts=Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,analyze:({issue})=>{
    roles.push(id)
    return {effect:'write',targets:[binding],evidence:[file],rationale,complete:true}
  }}]))
  const run=(op,args={},actor='human')=>bus.dispatch(op,args,{root,actor,analysts})
  const first=await run('sync')
  const {facts}=await run('facts')
  const issue=facts.uncertainties.find(u=>u.enclosing===entry)
  const {id}=issue
  const query=(start=entry,view='possible')=>run('effects',{start,binding,view})
  const kinds=report=>report.items.map(item=>item.kind).sort()
  assert.deepEqual(kinds(await query()),['read','write'])
  assert.equal((await query()).items.find(i=>i.kind==='read').path.at(-1).implicit,'result-value')
  for (const name of ['ignore','discard','condition']) assert.deepEqual(kinds(await query(name)),['write'])
  const {items:[opinion]}=await run('bindings generate',{ids:[id],dryRun:true})
  assert.deepEqual(roles.sort(),['proposer','reviewer'])
  assert(opinion.coverageGaps.includes('open-inputs'))
  assert.equal(opinion.rule.complete,false)
  assert.equal((await query(entry,'confirmed')).total,0)
  const resolve=(kinds,actor)=>run('uncertainty resolve',{id,rationale,
    supplementalFacts:{accesses:kinds.map(kind=>({from:entry,binding,kind}))}},actor)
  await assert.rejects(resolve(['write']),invalid)
  await assert.rejects(resolve(['read']),invalid)
  await assert.rejects(resolve(['read','write'],'ai'),{code:'HUMAN_REQUIRED'})
  await resolve(['read','write'])
  const active=await query(entry,'confirmed')
  assert.deepEqual(kinds(active),['read','write'])
  assert(active.items.every(r=>r.staticTruth==='unknown' && r.path[0].provenance==='human'))
  assert.equal(active.items.find(i=>i.kind==='read').path.at(-1).implicit,'result-value')
  assert.deepEqual((await run('facts')).facts,facts)
  roles.length=0
  put({[file]:code.replace('return items.pop()','items.pop()')})
  const update=await run('sync',{reanalyze:true})
  assert(update.stale.includes(id))
  assert.deepEqual(roles.sort(),['proposer','reviewer'])
  assert.equal((await query(entry,'confirmed')).total,0)
  assert.deepEqual(kinds(await query()),['write'])
  assert.equal(update.factsSha,(await run('sync',{full:true})).factsSha)
  put({[file]:code})
  assert.equal((await run('sync')).factsSha,first.factsSha)
  assert.equal((await query(entry,'confirmed')).total,0)
}))

test('a protocol ties both parts of an observed exchange to the declared slot',()=>fixture({
  'src/bag.py':`other=[]
class Bag:
    def __init__(self): self.values=[]
    def take(self): return self.values.pop()
    def ignore(self): self.values.pop()`
},async root=>{
  const run=(op,args={})=>bus.dispatch(op,args,{root,actor:'human'})
  await run('sync')
  const start='src/bag.py#Bag.take', binding='src/bag.py#Bag.values'
  const {facts}=await run('facts')
  const rows=facts.uncertainties.filter(u=>u.enclosing===start && u.evidence.flow?.contract)
  assert.deepEqual(rows.map(u=>u.reason.code).sort(),['RESULT_INPUT','VALUE_WRITE'])
  for (const u of rows) {
    const kind=u.subject.effectBound.slice(4)
    const resolve=binding=>run('uncertainty resolve',{id:u.id,rationale,kind,binding})
    await assert.rejects(resolve('src/bag.py#other'),invalid)
    await resolve(binding)
  }
  const result=await run('effects',{start,binding})
  assert.deepEqual(result.items.map(i=>i.kind).sort(),['read','write'])
  assert(result.items.every(i=>i.path.at(-1).contract.result==='previous'))
  assert.equal((await run('effects',{start:'src/bag.py#Bag.ignore',kind:'read',view:'possible'})).total,0)
}))

test('a provider contract follows imports and disappears when its method is replaced',()=>fixture({
  'src/index.js':`export const bag=new Set()`,
  'src/app.js':`import {bag} from './index'
export function consume(){return bag.delete('a')}
export function ignore(){bag.delete('b')}`
},async(root,put)=>{
  const run=(op,args={})=>bus.dispatch(op,args,{root})
  await run('sync')
  const get=start=>run('effects',{start,kind:'read'})
  const [read]=(await get('consume')).items
  assert.equal(read.staticTruth,'true')
  assert.equal(read.path.at(-1).contract.result,'membership')
  assert.equal((await get('ignore')).total,0)
  put({'src/patch.js':'Set.prototype.delete = replacement'})
  const change=await run('sync')
  assert.equal((await get('consume')).staticTruth,'unknown')
  assert.equal(change.factsSha,(await run('sync',{full:true})).factsSha)
}))

test('the host rejects contradictory operand roles before they can affect a proof',()=>{
  const contract={basis:'intrinsic',role:'source'}
  const read={kind:'read',argumentSite:{},contract}
  checkContract(read,'fixture')
  for (const bad of [{...read,kind:'write'},{...read,argumentSite:undefined},
    {...read,contract:{...contract,role:'destination'}},{...read,contract:{...contract,result:'previous'}},
    {...read,contract:{basis:'field',role:'receiver',result:'membership'}}])
    assert.throws(()=>checkContract(bad,'fixture'),{code:'PLUGIN_CONTRACT'})
})

const inventory='src/Inventory.java'
const sample=`public class Inventory {
  int quantity, revision;
  public int inspect(){ Inventory local=this; return local.quantity; }
  public int replace(){ Inventory local=this; return local.quantity++; }
  public int external(){ dispatch(); return inspect(); }
}`
const target=inventory+'#Inventory.quantity', other=inventory+'#Inventory.revision'
const inspect=inventory+'#inspect'
const selection={start:inspect,binding:target,kind:'write'}

test('explicit exclusion proofs stay query-local and a single uncovered frontier keeps the answer open',()=>
  fixture({[inventory]:sample},async root=>{
    const run=(op,args={})=>bus.dispatch(op,args,{root})
    await run('sync')
    const {projection:p}=await run('projection')
    const unfiltered=effects(p,{start:inspect})
    assert.equal(unfiltered.complete,false)
    assert.equal(effects(p,{start:inspect,kind:'write'}).truth,'unknown')
    assert.equal(effects(p,{start:inspect,binding:target}).truth,'unknown')
    const before=effects(p,{...selection,view:'frontiers'})
    assert.equal(before.staticTruth,'false')
    assert.equal(before.counts.frontiers,1)
    assert.equal(before.exclusions.total,1)
    assert.deepEqual(before.items[0].exclusion,{binding:target,kind:'read',reason:'direction'})
    for(const view of ['confirmed','possible','deferred','frontiers','assumptions']){
      const answer=await run('invaria_effects',{...selection,view,limit:1,offset:1})
      assert.equal(answer.staticTruth,'false')
      assert.equal(answer.complete,true)
      assert.deepEqual(answer.exclusions,before.exclusions)
    }
    const different=effects(p,{...selection,binding:other,kind:'read',view:'frontiers'})
    assert.equal(different.staticTruth,'false')
    assert.equal(different.items[0].exclusion.reason,'distinct-field')
    await assert.rejects(run('uncertainty resolve',{id:before.items[0].id,rationale,binding:other,kind:'read'}),invalid)
    assert.equal(effects(p,{...selection,kind:'read'}).staticTruth,'unknown')
    assert.equal(effects(p,{...selection,start:'replace'}).staticTruth,'unknown')
    assert.equal(effects(p,{...selection,start:'external'}).staticTruth,'unknown')
    assert.deepEqual(effects(p,{start:inspect}),unfiltered)
    const u=p.uncertainties.find(i=>i.id===before.items[0].id)
    const {evidence:e}=u
    const variants=[{...u,status:'partial'},{...u,status:'stale'},{...u,status:'escalated'},
      {...u,localReview:{missing:1}},{...u,layer:'framework'},
      {...u,evidence:{...e,symbolHints:[{symbolId:other}]}},
      {...u,evidence:{...e,setDigest:'wide',candidateCount:2}},
      ...[{truncated:true},{contract:undefined},{contract:{...e.flow.contract,basis:'protocol'}},
        {inputGaps:[{}]},{unboundInputs:true},{declared:false},{targets:[target,other]}].map(patch=>
        ({...u,evidence:{...e,flow:{...e.flow,...patch}}}))]
    for (const issue of variants) {
      const projection={...p,uncertainties:[issue],candidateSets:{wide:[target,other]}}
      const result=effects(projection,{...selection,kind:'read',binding:other,view:'possible'})
      assert.equal(result.staticTruth,'unknown')
      assert.equal(result.exclusions,undefined)
    }
  }))

test('offline map preserves open evidence while filtering an entry by operation and declaration',()=>
  fixture({[inventory]:sample},async root=>{
    const run=(op,args={})=>bus.dispatch(op,args,{root})
    await run('sync')
    const {artifacts:[file]}=await run('render',{out:'map.html'})
    await offline(async page=>{
      await load(page,fs.readFileSync(file,'utf8'))
      await page.locator('[data-tab="entries"]').click()
      await page.locator('[data-entry="'+inspect+'"]').click({timeout:3000})
      const panel=page.locator('[data-effects="'+inspect+'"]')
      await panel.getByLabel('目标资源').selectOption(target)
      await panel.getByLabel('读写类型').selectOption('write')
      assert.match(await panel.innerText(),/静态证据已在分析范围内排除/)
      await panel.locator('[data-effect-view="frontiers"]').click()
      assert.equal(await panel.locator('[data-exclusion="direction"]').count(),1)
      await panel.getByLabel('读写类型').selectOption('read')
      assert.equal(await panel.locator('[data-exclusion]').count(),0)
      await page.setViewportSize({width:375,height:740})
      assert(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth+1))
    })
  }))
