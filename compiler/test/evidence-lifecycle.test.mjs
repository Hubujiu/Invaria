import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {bus} from '../commands/index.mjs'
import {load,offline} from '../eval/browser.mjs'
import {effects,trace} from '../model/navigation.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const api='src/visit.js', store='src/store.js', cfg='invaria.bindings.json'
const source=`export const rows=[1], A=new Map(), B=new Map(), C=new Map()
export function save(){A.clear()}
export function drop(){B.clear()}
export function unrelated(){C.clear()}`
const calls=`import {rows,save,drop} from './store'
function visit(callback){rows.forEach(callback)}
export function left(){visit(save)}
export function right(){visit(drop)}
export function other(){visit(load())}`
const ready=calls.replace('visit(load())','visit(save)')
const key=name=>store+'#'+name
const rationale='Review the callback supplied to this operation.'

test('one callback witness stays scoped from suggestion through review, expiry and offline queries',t=>
  fixture({[api]:calls,[store]:source},async(root,put)=>{
    const pool=new WorkerPool()
    t.after(()=>pool.close())
    // Both opinions are local fixtures. The import and decision use the public commands.
    const analysts=Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,analyze:()=>({
      effect:'call',targets:[key('save')],complete:false,evidence:[store],rationale
    })}]))
    const ask=(cmd,args={},actor='human')=>pool.run(()=>bus.dispatch(cmd,args,{root,actor,analysts}))
    const sync=edit=>{if(edit)put(edit);return ask('sync')}
    await sync()
    const {facts}=await ask('facts')
    const {id,enclosing:from,evidence:{flow}}=facts.uncertainties.find(u=>u.evidence.flow?.callback)
    assert.deepEqual(flow.targets,['drop','save'].map(key))
    assert.deepEqual(flow.parameter,{owner:from,index:0})
    assert(flow.inputGaps.length)
    const resolve=actor=>ask('uncertainty resolve',{id,rationale,
      supplementalFacts:{calls:flow.targets.map(to=>({from,to}))}},actor)
    const projection=async()=>(await ask('projection')).projection
    const reports=[]
    async function check(status,other) {
      const p=await projection(), approved=status==='resolved'
      const issue=p.uncertainties.find(u=>u.id===id)
      assert.equal(issue.status,status)
      assert.equal(!!issue.evidence.flow.inputGaps,!other)
      const compare=async(cmd,args,query)=>{
        const {variant,generationId,...actual}=await ask(cmd,args)
        assert.deepEqual(query(p,args),actual)
        return actual
      }
      for(const [start,target] of Object.entries({left:'A',right:'B',other})){
        for(const view of ['possible','confirmed']){
          const result=await compare('effects',{start,kind:'write',view},effects)
          const wanted=target && approved===(view==='confirmed') ? [key(target)] : []
          assert.deepEqual(result.items.map(row=>row.binding),wanted,[status,start,view].join(' '))
          assert.equal(result.staticTruth,'unknown')
          assert.equal(result.counts.static,0)
          assert.equal(result.truth,approved?'true':'unknown')
          if(!approved) assert.equal(result.complete,false)
          for(const item of result.items){
            assert.deepEqual(approved?item.assumptions:item.hypotheses,[id])
            const step=item.path.find(e=>e.uncertaintyId===id)
            assert.equal(step.provenance,approved?'human':'candidate')
            const supplied=status==='partial' && start==='left'
            assert.equal(step.bindingId,supplied?issue.resolution.business.id:undefined)
          }
        }
        for(const name of ['A','B','C']){
          const path=await compare('trace',{start,end:key(name)},trace)
          assert.equal(path.connected,approved && name===target)
        }
      }
      if(status==='partial' || status==='stale' && !other){
        const {artifacts:[file]}=await ask('render',{out:'map.html'})
        reports.push({p,html:fs.readFileSync(file,'utf8')})
      }
      return p
    }
    const original=await check('pending')
    const invalid={code:'INVALID_RESOLUTION'}
    put({[cfg]:{version:1,bindings:[{id:'extra',uncertaintyId:id,from,kind:'call',target:key('unrelated'),
      complete:false,evidence:[store],rationale}]}})
    await assert.rejects(ask('bindings import'),invalid)
    await assert.rejects(resolve('human'),invalid)
    assert.deepEqual(await projection(),original)
    put({[cfg]:null})
    const draft=await ask('bindings generate',{ids:[id]})
    assert.deepEqual(draft.counts,{partial:1})
    const {reviewDigest,generationId}=await ask('bindings preview')
    await check('pending')
    await ask('bindings import',{reviewDigest,generationId})
    const partial=await check('partial')
    assert.deepEqual((await ask('facts')).facts,facts)
    await assert.rejects(resolve('human'),invalid)
    assert.deepEqual(await projection(),partial)

    await sync({[api]:ready})
    const stale=await check('stale','A')
    await assert.rejects(resolve('ai'),{code:'HUMAN_REQUIRED'})
    assert.deepEqual(await projection(),stale)
    await resolve('human')
    await check('resolved','A')
    await sync({[api]:calls})
    await check('stale')
    await sync({[api]:ready})
    await check('stale','A')

    // Replay the exported reports after the live approval has expired.
    await offline(async page=>{
      for(const {p,html} of reports){
        assert.deepEqual((await load(page,html)).projections,[p])
        await page.locator('[data-tab="entries"]').click()
        for(const start of ['left','right','other'].map(name=>api+'#'+name)){
          await page.locator('[data-entry="'+start+'"]').click()
          const panel=page.locator('[data-effects="'+start+'"]')
          await panel.getByLabel('读写类型').selectOption('write')
          for(const view of ['confirmed','possible']){
            await panel.locator('[data-effect-view="'+view+'"]').click()
            const actual=await panel.locator('[data-proof]').evaluateAll(nodes=>
              nodes.map(n=>[n.dataset.binding,n.dataset.proof]))
            assert.deepEqual(actual,effects(p,{start,kind:'write',view}).items.map(i=>[i.binding,'candidate']))
          }
        }
      }
    })
  }))
