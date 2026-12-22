import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { all,any,pathConclusion } from '../../model/reasoning.mjs'
import { bus } from '../../commands/index.mjs'
import { transaction } from '../../core/store.mjs'
import { fixture } from '../../test/helpers.mjs'
import { offline,load } from '../browser.mjs'

const api = root => (name,args={})=>bus.dispatch(name,args,{root})
const entry = 'src/publishing/api.ts#Publish'
const source = 'src/client/submit.ts'
export const cases = {
  'three-valued'() {
    const values = ['false','unknown','true']
    for (const [i,a] of values.entries()) for (const [j,b] of values.entries()) {
      assert.equal(all([a,b]),values[Math.min(i,j)])
      assert.equal(any([a,b]),values[Math.max(i,j)])
    }
    assert.equal(pathConclusion(null,[]).truth,'false')
    assert.equal(pathConclusion(null,['pending']).truth,'unknown')
    assert.equal(pathConclusion(null,[],[],true).truth,'unknown')
    assert.equal(pathConclusion([{provenance:'static'}],['other']).staticTruth,'true')
    assert.equal(pathConclusion([{uncertaintyId:'ai'}],[]).staticTruth,'unknown')
  },
  'negative-paths':()=>fixture({
    'src/main.ts':'export function caller(cb:any){cb()}',
    'src/other.ts':'export function target(){}',
    'src/bad.ts':'export function broken('
  },async root=>{
    const run = api(root)
    await run('sync')
    const {id} = (await run('uncertainties')).items[0]
    const trace = start=>run('trace',{start,end:'target'})
    const unresolved = await trace('src/main.ts')
    assert.equal(unresolved.truth,'unknown')
    assert.deepEqual(unresolved.assumptions,[id])
    const parse = await trace('src/bad.ts')
    assert.equal(parse.staticTruth,'unknown')
    assert.equal(parse.assumptions.length,1)
    await run('uncertainty dismiss',{id,rationale:'checked by reviewer'})
    const dismissed = await trace('caller')
    assert.equal(dismissed.truth,'false')
    assert.equal(dismissed.staticTruth,'unknown')
    assert.deepEqual(dismissed.assumptions,[id])
    assert.equal((await trace('src/other.ts')).staticTruth,'false')
  }),
  'scope-closure':()=>fixture({},async root=>{
    const calls = [['f','g'],['g','h'],['h','f'],['a','f'],['a','g'],['z','b']].map(([from,to])=>({from,to}))
    await transaction(root,'read',({read})=>{
      const records = read.upstream(calls,[['g','first'],['g','first'],['h','second']])
      assert.deepEqual(records.map(r=>[r.symbol,r.entity]),['a','f','g','h'].flatMap(id=>[[id,'first'],[id,'second']]))
      assert.deepEqual(read.upstream(calls,[]),[])
    })
  }),
  'conditional-proof':()=>fixture('review',async(root,put)=>{
    const run = api(root)
    const first = await run('sync',{initFromRepo:true})
    assert.equal(first.verdict,'blocked')
    assert.equal(first.builds[0].truth,'unknown')
    const {id} = (await run('uncertainties')).items[0]
    const args = {start:'Submit',end:'documents'}
    assert.equal((await run('trace',args)).truth,'unknown')
    assert.equal((await run('trace',{start:'Welcome',end:'documents',depth:1})).truth,'unknown')
    await run('uncertainty resolve',{id,rationale:'example',actor:'ai',to:entry})
    const route = await run('route',{entity:'documents',caller:'Submit'})
    const trace = await run('trace',args)
    for (const proof of [route,trace]) {
      assert.equal(proof.truth,'true')
      assert.equal(proof.staticTruth,'unknown')
      assert.deepEqual(proof.assumptions,[id])
    }
    const {model} = await run('model')
    assert.equal(model.reasoning.truth,'true')
    assert.equal(model.reasoning.staticTruth,'unknown')
    assert.equal(model.entities[0].proofs[0].staticTruth,'true')
    assert.equal(model.reasoning.summary.ai,1)
    const scoped = await run('assumptions',{actor:'ai',rule:'OWNER_WRITE'})
    assert.deepEqual(scoped.items.map(a=>a.id),[id])
    assert.equal(scoped.rules[0].staticTruth,'unknown')
    const before = fs.readFileSync(path.join(root,source),'utf8')
    put({[source]:before.replace('draft','fresh')})
    await run('sync')
    const next = await run('assumptions')
    assert.equal(next.summary.ai,0)
    assert.equal(next.items[0].status,'stale')
    await run('uncertainty resolve',{id,rationale:'violation',actor:'human',to:'src/publishing/api.ts#Save'})
    const privateRule = (await run('model')).model.reasoning.rules.find(r=>r.rule==='PRIVATE_ENTRY')
    assert.equal(privateRule.truth,'false')
    assert.equal(privateRule.staticTruth,'unknown')
    assert.deepEqual(privateRule.assumptions,[id])
    put({'src/client/wrong.ts':"import {documents} from '../archive/data'; export function wrong(){documents.clear()}"})
    await run('sync')
    assert.equal((await run('assumptions')).staticTruth,'false')
    return {actual:['unknown','conditional','stale','conditional-violation','static-violation']}
  }),
  'visible-assumptions':()=>fixture('review',async(root,put)=>{
    const run = api(root)
    put({'src/client/extra.ts':'export function hook(cb:any){cb()}',
      'src/client/inactive.rs':'#[cfg(feature = "fast")]\npub fn optional() {}'})
    await run('sync',{initFromRepo:true})
    const {items} = await run('uncertainties')
    const resolve = items.find(u=>u.site.file===source), dismiss = items.find(u=>u.site.file.endsWith('extra.ts'))
    await run('uncertainty resolve',{id:resolve.id,to:entry,actor:'ai',rationale:'example'})
    await run('uncertainty dismiss',{id:dismiss.id,actor:'human',rationale:'safe'})
    const result = await run('check',{out:'out'})
    assert.equal(result.verdict,'pass')
    const {reasoning} = (await run('projection')).projection
    assert.deepEqual(reasoning.summary,{ai:1,human:1,inactive:1,blindSpots:1,unresolved:1})
    assert.equal(reasoning.truth,'unknown')
    assert.equal(reasoning.staticTruth,'unknown')
    const file = name=>fs.readFileSync(path.join(root,'out',name),'utf8')
    assert.match(file('report.md'),/AI 1，人工 1/)
    const sarif = JSON.parse(file('report.sarif')).runs[0]
    assert.deepEqual(sarif.properties.reasoning,reasoning)
    assert.equal(sarif.results[0].properties.truth,'unknown')
    assert(sarif.results[0].partialFingerprints['invaria/ast/v1'])
    await offline(async page=>{
      await load(page,file('index.html'))
      await page.setViewportSize({width:375,height:740})
      for (const key of ['rules','coverage']) {
        await page.locator('[data-tab="'+key+'"]').click()
        assert.match(await page.locator('[data-reasoning]').innerText(),/AI 1，人工 1.*条件编译未激活 1/)
        if (key==='rules') {
          const owner = page.locator('[data-conclusion="OWNER_WRITE"]').first()
          assert.match(await owner.innerText(),/仅静态 · 未确定/)
          await owner.locator('summary').click()
          await owner.locator('[data-issue="'+resolve.id+'"]').waitFor()
          assert.match(await owner.innerText(),/AI/)
          assert(await owner.evaluate(n=>n.scrollWidth<=n.clientWidth+1))
        }
      }
    })
    return {actual:reasoning.summary}
  })
}
