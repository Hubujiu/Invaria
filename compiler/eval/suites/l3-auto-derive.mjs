import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { bus } from '../../commands/index.mjs'
import { fixture } from '../../test/helpers.mjs'
import { offline,load } from '../browser.mjs'
import { dynamicSource } from './resolution-loop.mjs'

const file = 'src/orders/checkout.ts'
const api = root => (name,args={})=>bus.dispatch(name,args,{root})
const direct = "import { Stock } from '../ledger/data.ts'\nexport function illegal(){ Stock.set('k',0) }\n"
function repository(root) {
  const git = (...args)=>execFileSync('git',['-c','user.name=Invaria Eval','-c','user.email=static@example.invalid',
    '-c','commit.gpgSign=false','-c','core.hooksPath=/dev/null',...args],{cwd:root,encoding:'utf8',stdio:'pipe'}).trim()
  const commit = () => {
    git('add','src','invaria.json')
    git('commit','-qm','fixture')
    return git('rev-parse','HEAD')
  }
  git('init','-q')
  return {git,commit}
}
export async function reviewProject(root,put,out) {
  const run = api(root)
  const {git,commit} = repository(root)
  put({
    [file]:dynamicSource,'src/catalog/before.ts':direct,'src/orders/removed.ts':'export function old(fn:any){ fn() }',
    'src/catalog/neutral.ts':'export function title() { return 0 }',
    'src/orders/escalate.ts':dynamicSource.replace('inventory/api','catalog/neutral').replace('Checkout','pick')
  })
  const base = commit()
  await run('sync',{initFromRepo:true})
  const {id} = (await run('uncertainties')).items.find(u=>u.site.file===file)
  await run('uncertainty resolve',{id,to:'src/inventory/api.ts#Reserve',actor:'ai',rationale:'Entry verified in base snapshot'})
  const baseline = await run('status')
  put({[file]:dynamicSource.replace("('a',1)","('b',2)"),'src/orders/removed.ts':null,
    'src/catalog/before.ts':null,'src/orders/after.ts':direct,'src/orders/new.ts':'export function now(cb:any){ cb() }',
    'src/orders/escalate.ts':dynamicSource.replace('Checkout','pick')})
  const head = commit()
  put({[file]:'this file is deliberately not part of either commit'})
  const response = await run('pr',{base,head,...(out && {out})})
  assert.deepEqual(await run('status'),baseline)
  assert.equal(git('rev-parse','HEAD'),head)
  assert(fs.readFileSync(path.join(root,file),'utf8').startsWith('this file'))
  const {review} = response
  assert.equal(review.base.revision,base)
  assert.equal(review.head.revision,head)
  assert.deepEqual(review.resolutionsBecameStale.map(u=>u.id),[id])
  assert.deepEqual(review.violationsAdded.map(v=>v.file),['src/orders/after.ts'])
  assert.deepEqual(review.violationsRemoved.map(v=>v.file),['src/catalog/before.ts'])
  assert.deepEqual(review.uncertaintiesResolved.map(u=>u.site.file),['src/orders/removed.ts'])
  assert.deepEqual(review.uncertaintiesAdded.map(u=>u.site.file),['src/orders/new.ts'])
  assert.deepEqual(review.uncertaintiesEscalated.map(u=>u.site.file),['src/orders/escalate.ts'])
  return response
}

export const cases = {
  'policy-review':()=>fixture('polyglot/typescript',async (root,put)=>{
    const run = api(root)
    const {commit} = repository(root)
    const base = commit()
    await run('sync',{initFromRepo:true})
    const prior = await run('policy show')
    put({'invaria.json':{},'invaria.analysis.json':{ecmascript:{variants:{proposal:{}}}}})
    const {review,verdict} = await run('pr',{base,head:'WORKTREE',out:'report'})
    assert.equal(review.head.verdict,'pass')
    assert.equal(verdict,'review')
    assert.deepEqual(review.policy,{changed:true,analysisChanged:true,requiresApproval:true})
    assert.deepEqual(review.head.variants,['default'])
    assert.deepEqual(await run('policy show'),prior)
    const get = file=>fs.readFileSync(path.join(root,'report',file),'utf8')
    assert.match(get('report.md'),/仓库策略有变化/)
    await offline(async page=>{
      await load(page,get('index.html'))
      await page.getByRole('button',{name:'查看策略变更'}).click()
      assert.equal(await page.locator('#app').getAttribute('data-page'),'diff')
      assert.match(await page.locator('main').innerText(),/两侧按基准配置分析/)
    })
  }),
  'wide-review':()=>fixture('review',async (root,put)=>{
    const run = api(root)
    const actions = Array.from({length:18},(_,i)=>'export function safe'+i+'(){}').join('\n')
    put({'src/client/actions.ts':actions+"\nexport {Publish} from '../publishing/api.ts'",
      'src/client/submit.ts':"import * as actions from './actions.ts'\nexport function Submit(op:string){ actions[op]('note','hello') }"})
    const r = await run('check',{initFromRepo:true,out:'report'})
    assert.equal(r.verdict,'blocked')
    const {items:[{id}]} = await run('uncertainties')
    const {uncertainty:u,generationId} = await run('uncertainty inspect',{id})
    assert.equal(u.scope,'CRITICAL_PROTECTED')
    assert.deepEqual(u.entities,['documents'])
    assert.equal(u.evidence.candidateCount,19)
    assert.equal(u.evidence.nextOffset,16)
    assert(!u.evidence.candidates.some(c=>c.name==='Publish'))
    const next = await run('uncertainty inspect',{id,offset:u.evidence.nextOffset,generationId})
    const last = next.uncertainty.evidence.candidates.map(c=>c.name)
    assert.deepEqual(last,['safe16','safe17','Publish'])
    assert.equal((await run('refs',{target:'Publish',kind:'unknown'})).items[0].uncertaintyId,id)
    assert.equal((await run('impact',{target:'Publish',possible:true})).items[0].uncertaintyId,id)
    assert(!(await run('trace',{start:'Submit',end:'documents'})).connected)
    await offline(async page=>{
      await load(page,fs.readFileSync(path.join(root,'report/index.html'),'utf8'))
      await page.locator('[data-tab="review"]').click()
      await page.locator('[data-issue="'+id+'"]').click()
      const panel = page.locator('[data-detail="'+id+'"]')
      await panel.getByLabel('查看更多候选').click()
      assert.equal(await panel.getByText('Publish',{exact:true}).count(),1)
      assert.equal(await panel.getByLabel('查看更多候选').count(),0)
    })
    return {actual:{scope:u.scope,total:u.evidence.candidateCount,last},regression:'scope-regression'}
  }),
  'review-after-sync':()=>fixture('review',async (root,put)=>{
    const {commit} = repository(root)
    const run = api(root)
    const base = commit()
    await run('sync',{initFromRepo:true})
    const {items:[{id}]} = await run('uncertainties')
    const owner = 'src/publishing/api.ts'
    const text = fs.readFileSync(path.join(root,owner),'utf8')
    await run('uncertainty resolve',{id,to:owner+'#Publish',rationale:'Review before upstream edit'})
    put({[owner]:text+'\nexport function Preview() {}'})
    const head = commit()
    const before = (await run('pr',{base,head})).review.resolutionsBecameStale
    assert.deepEqual(before.map(r=>r.reason),['evidence-changed'])
    assert.deepEqual((await run('sync')).stale,[id])
    const snapshot = await run('status')
    const after = (await run('pr',{base,head})).review.resolutionsBecameStale
    assert.deepEqual(after,before)
    assert.deepEqual((await run('pr',{base:head,head})).review.resolutionsBecameStale,[])
    assert.deepEqual(await run('status'),snapshot)
    put({[owner]:text})
    assert.equal((await run('sync')).verdict,'blocked')
    assert.equal((await run('uncertainty inspect',{id})).uncertainty.status,'stale')
    return {actual:after.map(r=>r.reason),regression:'stale-miss'}
  }),
  publication:()=>fixture('review',async root=>{
    const run = api(root)
    assert.equal((await run('sync',{initFromRepo:true})).verdict,'blocked')
    const {projection:p} = await run('projection')
    const owner = p.topology.modules.find(m=>m.id==='publishing')
    assert.deepEqual(owner.owned,['documents'])
    assert.match(owner.summary,/发布一份完成复核的文档/)
    assert.doesNotMatch(JSON.stringify(p),/stock|inventory|warehouse/i)
    assert.equal(p.uncertainties.length,1)
    const [u] = p.uncertainties
    assert.equal(u.scope,'CRITICAL_PROTECTED')
    assert.deepEqual(u.entities,['documents'])
    const entry = p.capabilities.find(c=>c.name==='Submit')
    assert.deepEqual(entry.calls,[])
    assert.deepEqual(entry.uncertainFrontiers,[u.id])
    const route = await run('route',{entity:'documents',entry:'Publish'})
    assert(route.connected)
    assert.deepEqual(route.items.map(i=>i.kind),['call','write'])
    const result = await run('uncertainty resolve',{id:u.id,to:'src/publishing/api.ts#Save',
      actor:'ai',rationale:'Exercise private entry policy on a reviewed call'})
    assert.equal(result.verdict,'blocked')
    const {projection:after} = await run('projection')
    assert(after.diagnostics.some(d=>d.rule==='PRIVATE_ENTRY' && d.provenance==='ai'))
    return {actual:{summary:owner.summary,route:route.items.map(i=>i.to),scope:u.scope,reviewed:after.diagnostics.map(d=>d.rule)}}
  }),
  profiles:async ()=>{
    const actual = {}
    for (const fixtureName of ['market','polyglot/mixed','polyglot/hybrid','boundaries/native']) {
      await fixture(fixtureName,async root=>{
        const run = api(root)
        const r = await run('sync',{initFromRepo:true})
        for (const {variant} of r.builds) {
          const {projection:p} = await run('projection',{variant})
          assert(p.topology.modules.every(m=>m.summary && m.files.length && m.languages.length))
          assert(p.capabilities.length)
          for (const c of p.capabilities) {
            assert(c.summary && c.id && c.site)
            assert(c.calls.every(i=>p.calls[i]))
            assert(c.effects.every(i=>p.accesses[i]))
            assert(c.uncertainFrontiers.every(id=>p.uncertainties.some(u=>u.id===id)))
          }
          if (fixtureName==='polyglot/hybrid') for (const name of ['Checkout','Place']) {
            const c = p.capabilities.find(c=>c.name===name)
            assert(c.calls.length>=3 && c.effects.some(i=>p.accesses[i].kind==='write'))
          }
          actual[fixtureName+'@'+variant]=[p.topology.modules.length,p.capabilities.length,p.entities.length]
        }
      })
    }
    return {actual}
  },
  'review-diff':()=>fixture('polyglot/typescript',async (root,put)=>{
    const {review} = await reviewProject(root,put)
    return {actual:Object.fromEntries(Object.entries(review).filter(([,v])=>Array.isArray(v)).map(([k,v])=>[k,v.length]))}
  }),
  reports:()=>fixture('market',async (root,put)=>{
    const run = api(root)
    put({'src/orders/invalid.ts':"import { stock } from '../ledger/index.ts'\nexport function incorrect(){stock.set('x',0)}"})
    const {verdict} = await run('check',{initFromRepo:true,out:'report'})
    assert.equal(verdict,'blocked')
    const get = name=>fs.readFileSync(path.join(root,'report',name),'utf8')
    const {projections:[p]}=JSON.parse(get('model.json'))
    assert.deepEqual(p,(await run('projection')).projection)
    const sarif=JSON.parse(get('report.sarif'))
    assert.equal(sarif.version,'2.1.0')
    assert.deepEqual(sarif.runs[0].results.map(r=>r.ruleId),p.diagnostics.map(d=>d.rule))
    assert(sarif.runs[0].results.some(r=>r.level==='error' && r.ruleId==='OWNER_WRITE'))
    assert(get('report.md').includes('OWNER') && get('report.md').includes('阻断'))
    const prior = await run('status')
    await assert.rejects(run('check',{out:'src/output.html'}),{code:'INVALID_OUTPUT'})
    assert.deepEqual(await run('status'),prior)
    assert(!fs.existsSync(path.join(root,'src/output.html')))
  }),
  'offline-map':async ()=>(await import('../maps.mjs')).checkMaps()
}
