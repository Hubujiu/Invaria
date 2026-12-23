import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { bus } from '../../commands/index.mjs'
import { fixture } from '../../test/helpers.mjs'
import { validateSaleor } from '../../test/validate-business.mjs'
import { load,offline } from '../browser.mjs'

const config = 'invaria.bindings.json'
const guard = 'src/client/guard.ts'
const settings = 'src/client/settings.ts'
const submit = 'src/client/submit.ts'
const extra = 'src/client/another.ts'
const save = 'src/publishing/api.ts#Save'
const bypass = "import { Submit } from './submit.ts'\nexport function Bypass(){ Submit('Save','id','text') }"
const read = (root,file)=>fs.readFileSync(path.join(root,file),'utf8')
const runCase = fn=>()=>fixture('bindings',async(root,put)=>{
  const run = (name,args={},actor='human')=>bus.dispatch(name,args,{root,actor})
  const rule = JSON.parse(read(root,config)).bindings[0]
  const bind = (...bindings)=>put({[config]:{version:1,bindings}})
  const first = await run('sync',{initFromRepo:true})
  assert.equal(first.verdict,'blocked')
  const [u] = (await run('facts')).facts.uncertainties
  const trace = ()=>run('trace',{start:'Submit',end:'documents'})
  const current = async()=>(await run('uncertainty inspect',{id:u.id})).uncertainty
  return fn({root,put,run,rule,bind,first,u,trace,current})
})

export const cases = {
  'opt-in':runCase(async({run,first,rule,u,trace,current})=>{
    const facts = (await run('facts')).facts
    const history = await run('history')
    const preview = await run('bindings preview')
    assert.equal(preview.generationId,first.generationId)
    assert.equal(preview.items[0].uncertaintyId,u.id)
    assert.deepEqual(await run('history'),history)
    assert.equal((await trace()).truth,'unknown')
    await assert.rejects(run('bindings import',{generationId:first.generationId+1}),{code:'GENERATION_CHANGED'})
    const args = {reviewDigest:preview.reviewDigest,generationId:first.generationId}
    const applied = await run('bindings import',args,'ai')
    assert.equal(applied.verdict,'pass')
    assert.equal(applied.factsSha,first.factsSha)
    assert.deepEqual((await run('facts')).facts,facts)
    const proof = await trace()
    assert.deepEqual([proof.truth,proof.staticTruth,proof.assumptions],['true','unknown',[u.id]])
    assert.equal(proof.items[0].bindingId,rule.id)
    assert.deepEqual(proof.items.map(e=>e.provenance),['ai','static','static'])
    assert.equal((await current()).resolution.business.id,rule.id)
    assert.equal((await run('assumptions',{actor:'ai'})).items[0].bindingId,rule.id)
    assert.deepEqual((await run('bindings import')).change.unchanged,[u.id])
    assert.equal((await run('uncertainty history',{id:u.id})).total,1)
    const undone = await run('undo')
    assert.equal(undone.change.command,'bindings import')
    assert.equal(undone.verdict,'blocked')
    assert.equal((await current()).status,'pending')
    assert.equal((await run('sync')).verdict,'blocked')
    return {actual:[first.verdict,applied.verdict,undone.verdict],regression:'provenance-leak'}
  }),
  'partial-candidates':runCase(async({run,rule,bind,u,current,trace})=>{
    const {target,complete,...partial} = rule
    bind({...partial,targets:[target,save]})
    const result = await run('bindings import')
    assert.equal(result.verdict,'blocked')
    const active = await current()
    assert.equal(active.status,'partial')
    assert.deepEqual(active.businessTargets,[target,save])
    assert.equal(active.action,'block')
    assert.equal(active.truth,'unknown')
    assert.equal((await trace()).connected,false)
    assert.deepEqual((await trace()).uncertainFrontiers,[u.id])
    assert.equal((await run('refs',{target,kind:'unknown'})).items[0].bindingId,rule.id)
    assert.equal((await run('coverage')).bindings.partial,1)
    assert.equal((await run('uncertainties',{status:'partial'})).items[0].id,u.id)
    return {actual:[active.status,active.truth,result.verdict],regression:'false-certainty'}
  }),
  'custom-policy':()=>fixture({
    'invaria.json':{modules:{client:'src/client',orders:'src/orders'},
      uncertainty:{INTERNAL_CONTAINED:'block',CROSS_BOUNDARY:'warn'}},
    'src/client/request.ts':'export function Route(cb){cb()}',
    'src/orders/action.ts':'export function Save(){return 1}',
    [config]:{version:1,bindings:[{id:'route',kind:'call',from:'src/client/request.ts#Route',
      expression:'cb()',target:'src/orders/action.ts#Save',evidence:['src/orders/action.ts'],
      rationale:'One possible callback'}]}
  },async(root,put)=>{
    const run = (name,args={})=>bus.dispatch(name,args,{root})
    assert.equal((await run('sync',{initFromRepo:true})).verdict,'blocked')
    assert.equal((await run('bindings import')).verdict,'blocked')
    for (const status of ['partial','stale']) {
      const [hit] = (await run('uncertainties')).items
      assert.equal(hit.status,status)
      assert.equal(hit.scope,'CROSS_BOUNDARY')
      assert.equal(hit.action,'block')
      if (status==='partial') {
        put({'src/orders/action.ts':'export function Save(){return 2}'})
        assert.equal((await run('sync')).verdict,'blocked')
      }
    }
    return {actual:['block','block','block'],regression:'false-certainty'}
  }),
  'read-write':runCase(async({run,put,bind})=>{
    const target = 'src/archive/data.ts#documents', file = 'src/client/ops.ts'
    const data = 'src/client/routes.json'
    const kinds = ['read','write']
    const pack = {id:'fw-storage',kind:'framework',version:'1',languages:['lang-ecmascript'],imports:['example-store'],
      rules:kinds.map(kind=>({match:{kind:'call-anchor',module:'example-store',chain:[kind]},
        emit:{kind,domain:'sql',name:'$arg0'}}))}
    put({'fw.json':pack,[data]:{route:'documents'},[file]:"import {read,write} from 'example-store'\n"+
      "export function Read(key:string){read(key)}\nexport function Write(key:string){write(key)}"})
    await run('plugin install',{source:'fw.json'})
    const facts = (await run('facts')).facts
    const rules = kinds.map(kind=>{
      const hit = facts.uncertainties.find(u=>u.reason.expression===kind+'(key)')
      return {id:'store-'+kind,kind,target,from:hit.enclosing,uncertaintyId:hit.id,variant:'default',
        complete:true,evidence:[data],rationale:'Only the document store is configured'}
    })
    bind(rules[0],{...rules[1],kind:'read'})
    await assert.rejects(run('bindings import'),{code:'INVALID_BINDINGS'})
    bind(...rules)
    const result = await run('bindings import')
    assert.equal(result.verdict,'blocked')
    assert.equal(result.change.resolved,2)
    const model = (await run('model')).model
    assert.deepEqual(model.accesses.filter(e=>e.bindingId).map(e=>[e.kind,e.binding,e.provenance]),
      kinds.map(kind=>[kind,target,'human']))
    const [violation] = model.diagnostics.filter(d=>d.rule==='OWNER_WRITE')
    assert.equal(violation.uncertaintyId,rules[1].uncertaintyId)
    assert.equal(violation.staticTruth,'unknown')
    assert.deepEqual((await run('facts')).facts,facts)
    put({[data]:null})
    assert.deepEqual((await run('sync')).stale.sort(),rules.map(r=>r.uncertaintyId).sort())
    assert.equal((await run('findings',{rule:'OWNER_WRITE'})).total,0)
    return {actual:[...kinds,violation.rule],regression:'provenance-leak'}
  }),
  'evidence-drift':runCase(async({root,put,run,u,trace,current})=>{
    const original = read(root,settings)
    await run('bindings import')
    put({[settings]:'// note\n'+original+'\nexport const unrelated = 1\n'})
    assert.deepEqual((await run('sync')).stale,[])
    put({[settings]:original.replace('Publish','Save')})
    const changed = await run('sync')
    assert.deepEqual(changed.stale,[u.id])
    assert.equal(changed.verdict,'blocked')
    const stale = await current()
    assert.equal(stale.resolution.staleReason,'business-evidence-changed')
    assert.equal(stale.astDigest,u.astDigest)
    assert.equal(stale.dependencyDigest,u.dependencyDigest)
    assert.equal((await trace()).connected,false)
    await assert.rejects(run('bindings import'),{code:'BINDING_REVIEW_REQUIRED'})
    const old = await run('bindings preview')
    put({[settings]:original})
    await assert.rejects(run('bindings import',{reviewDigest:old.reviewDigest}),{code:'BINDING_REVIEW_REQUIRED'})
    assert.equal((await run('status')).generationId,changed.generationId)
    assert.equal((await run('sync',{full:true})).verdict,'blocked')
    assert.equal((await current()).status,'stale')
    const {reviewDigest} = await run('bindings preview')
    assert.equal((await run('bindings import',{reviewDigest})).verdict,'pass')
    assert.equal((await run('undo')).verdict,'blocked')
    assert.equal((await current()).status,'stale')
    return {actual:stale.resolution.staleReason,regression:'stale-miss'}
  }),
  'direct-caller':runCase(async({root,put,run,rule,bind,u,current})=>{
    // Even a complete claim that cites only the constant must not survive
    // a new visible caller that bypasses the original guard.
    bind({...rule,evidence:[settings]})
    await run('bindings import')
    put({[extra]:bypass})
    assert.deepEqual((await run('sync')).stale,[u.id])
    assert.equal((await current()).resolution.staleReason,'business-evidence-changed')
    put({[extra]:null})
    const {reviewDigest} = await run('bindings preview')
    await run('bindings import',{reviewDigest})
    put({[guard]:read(root,guard).replace('op === publicAction','true')})
    assert.equal((await run('sync')).verdict,'blocked')
    assert.equal((await current()).resolution.staleReason,'business-evidence-changed')
    return {actual:['new-caller','changed-caller'],regression:'stale-miss'}
  }),
  'undo-renewal':runCase(async({root,put,run,u,current,trace})=>{
    const original = read(root,guard)
    await run('bindings import')
    put({[guard]:original.replace('op === publicAction','id && op === publicAction')})
    const next = await run('bindings preview')
    assert.equal(next.items[0].before,'stale')
    // No intermediate sync. Import expires the old claim and records the
    // approval of the changed guard in a single database transaction.
    const renewed = await run('bindings import',{reviewDigest:next.reviewDigest})
    assert.deepEqual(renewed.stale,[u.id])
    assert.deepEqual(renewed.change.imported,[u.id])
    assert.equal((await current()).status,'resolved')
    put({[guard]:original})
    assert.deepEqual((await run('sync')).stale,[u.id])
    assert.equal((await run('undo')).verdict,'blocked')
    assert.equal((await current()).status,'stale')
    assert.equal((await trace()).truth,'unknown')
    return {actual:['renewed','stale','stale'],regression:'stale-miss'}
  }),
  'guard-dependency':runCase(async({root,put,run,rule,bind,u,current})=>{
    // The declared guard imports the constant but the dispatch never does.
    // A cached policy edit and a fresh reanalysis must see identical evidence.
    bind({...rule,evidence:[guard+'#Guard']})
    await run('bindings import')
    const original = read(root,settings)
    put({[settings]:original.replace('Publish','Save')})
    const cached = await run('policy import')
    assert.equal(cached.verdict,'pass')
    assert.equal((await current()).status,'resolved')
    assert.deepEqual((await run('sync')).stale,[u.id])
    const stale = await current()
    assert.equal(stale.resolution.staleReason,'business-evidence-changed')
    assert.equal(stale.dependencyDigest,u.dependencyDigest)
    assert.equal(stale.astDigest,u.astDigest)
    return {actual:stale.resolution.staleReason,regression:'stale-miss'}
  }),
  'module-caller':runCase(async({root,put,run,rule,bind,u,current})=>{
    put({[guard]:"import { Submit } from './submit.ts'\nimport { publicAction } from './settings.ts'\n"+
      "Submit(publicAction,'id','text')"})
    bind({...rule,evidence:[guard]})
    assert.equal((await run('bindings import')).verdict,'pass')
    put({[settings]:read(root,settings).replace('Publish','Save')})
    assert.deepEqual((await run('sync')).stale,[u.id])
    const stale = await current()
    assert.equal(stale.resolution.staleReason,'business-evidence-changed')
    assert.equal(stale.action,'block')
    return {actual:stale.resolution.staleReason,regression:'stale-miss'}
  }),
  'declaration-drift':runCase(async({put,run,rule,bind,current,u})=>{
    await run('bindings import')
    put({[config]:JSON.stringify({bindings:[rule],version:1})})
    assert.deepEqual((await run('sync')).stale,[])
    bind(rule,{...rule,id:'conflict',target:save})
    assert.deepEqual((await run('sync')).stale,[u.id])
    assert.equal((await current()).resolution.staleReason,'binding-changed')
    await assert.rejects(run('bindings preview'),{code:'INVALID_BINDINGS'})
    bind({...rule,target:save})
    const {reviewDigest} = await run('bindings preview')
    const changed = await run('bindings import',{reviewDigest})
    assert.equal(changed.verdict,'blocked')
    const privateEntry = (await run('findings',{rule:'PRIVATE_ENTRY'})).items[0]
    assert.equal(privateEntry.uncertaintyId,u.id)
    assert.equal(privateEntry.staticTruth,'unknown')
    put({[config]:null})
    assert.deepEqual((await run('sync')).stale,[u.id])
    assert.equal((await current()).resolution.staleReason,'binding-changed')
    return {actual:['conflict','private','removed'],regression:'stale-miss'}
  }),
  'invalid-batch':runCase(async({root,put,run,rule,bind})=>{
    const prior = await run('status')
    const before = await run('history')
    const wrong = {code:'INVALID_BINDINGS'}
    for (const change of [
      {evidence:[]},{evidence:['../private']},{evidence:[guard+'#missing']},{actor:'human'},{from:'not-a-symbol'},
      {variant:'missing'},{targets:[save]},{expression:'unrelated()'},{condition:{}},{kind:'write'}
    ]) {
      bind({...rule,...change})
      await assert.rejects(run('bindings import'),wrong)
    }
    bind(rule,{...rule,id:'second',from:'src/client/other.ts#missing'})
    await assert.rejects(run('bindings import'),wrong)
    bind({...rule,target:guard+'#missing'})
    await assert.rejects(run('bindings import'),{code:'INVALID_RESOLUTION'})
    put({[config]:'{"version":1,"bindings":[],"bindings":[]}'})
    await assert.rejects(run('bindings import'),{code:'INVALID_JSON'})
    bind(rule)
    const original = read(root,submit)
    put({[submit]:original.replace('return actions','actions[op](id, text); return actions')})
    await assert.rejects(run('bindings import'),wrong)
    assert.deepEqual(await run('history'),before)
    assert.deepEqual(await run('status'),prior)
    assert.equal((await run('assumptions')).summary.human,0)
  }),
  'protected-stale':runCase(async({root,put,run,rule,bind})=>{
    put({[submit]:'export function Submit(cb:any){ return cb() }'})
    bind({...rule,expression:'cb()',target:save})
    assert.equal((await run('bindings import')).verdict,'blocked')
    assert.equal((await run('findings',{rule:'PRIVATE_ENTRY'})).total,1)
    put({[guard]:read(root,guard).replace('op === publicAction','true')})
    const stale = await run('sync')
    assert.equal(stale.verdict,'blocked')
    assert.equal((await run('findings',{rule:'PRIVATE_ENTRY'})).total,0)
    assert.equal((await run('uncertainties',{status:'stale'})).items[0].scope,'CRITICAL_PROTECTED')
    assert.equal((await run('trace',{start:'Submit',end:save})).truth,'unknown')
  }),
  'pr-revalidation':runCase(async({root,run,put,rule,bind,u})=>{
    const git = (...args)=>execFileSync('git',['-c','user.name=Invaria','-c','user.email=static@example.invalid',
      '-c','commit.gpgSign=false','-c','core.hooksPath=/dev/null',...args],{cwd:root,encoding:'utf8',stdio:'pipe'}).trim()
    const commit = ()=>{
      git('add','src','invaria.json',config)
      git('commit','-qm','review')
      return git('rev-parse','HEAD')
    }
    git('init','-q')
    const base = commit()
    await run('bindings import',{ref:base})
    const prior = await run('status')
    const original = read(root,guard)
    put({[guard]:original.replace('op === publicAction','true')})
    const head = commit()
    put({[guard]:original})
    const compare = async()=> (await run('pr',{base,head})).review
    const review = await compare()
    assert.equal(review.base.verdict,'pass')
    assert.equal(review.head.verdict,'blocked')
    assert.deepEqual(review.resolutionsBecameStale.map(r=>[r.id,r.reason]),[[u.id,'business-evidence-changed']])
    assert.deepEqual(await run('status'),prior)
    bind({...rule,rationale:'Changed on proposed branch'})
    const proposal = (await run('pr',{base,head:'WORKTREE'})).review
    assert.equal(proposal.policy.bindingsChanged,true)
    assert.equal(proposal.resolutionsBecameStale[0].reason,'binding-changed')
    await run('sync',{ref:head})
    assert.deepEqual((await compare()).resolutionsBecameStale,review.resolutionsBecameStale)
  }),
  'offline-evidence':runCase(async({root,run,put,rule,bind,u})=>{
    const text = '</script><img src=x onerror=alert(1)>'
    bind({...rule,complete:false,rationale:text})
    await run('bindings import')
    const file = name=>read(root,'out/'+name)
    await run('check',{out:'out'})
    const md = file('report.md')
    assert.match(md,/业务绑定 document-submit（仅候选）.*声明条件.*Publish/)
    assert.match(md,/依据 .*guard\.ts.*settings\.ts/)
    assert(!md.includes(text))
    const sarif = JSON.parse(file('report.sarif')).runs[0]
    assert.deepEqual(sarif.results.find(r=>r.properties.bindingId===rule.id).properties.evidence,rule.evidence)
    const before = file('index.html')
    put({[settings]:read(root,settings).replace('Publish','Save')})
    await run('check',{out:'out'})
    await offline(async page=>{
      await page.setViewportSize({width:375,height:740})
      for (const [status,html] of [['partial',before],['stale',file('index.html')]]) {
        await load(page,html)
        await page.locator('[data-tab="review"]').click()
        await page.locator('[data-issue="'+u.id+'"]').click()
        const detail = page.locator('.issue-detail')
        const binding = detail.locator('.binding')
        assert((await detail.innerText()).includes(text))
        assert.match(await binding.innerText(),/document-submit/)
        assert.match(await binding.innerText(),/publicAction/)
        assert.equal(await binding.locator('[data-source]').count(),3)
        assert(await binding.evaluate(n=>n.scrollWidth<=n.clientWidth+1))
        if (status==='partial') {
          assert.match(await binding.innerText(),/仅补充候选/)
          await binding.locator('[data-source]').last().click()
          assert.match(await page.locator('.source-dialog .focus').innerText(),/publicAction/)
        } else {
          assert.match(await detail.innerText(),/业务依据或直接调用方已变化/)
          assert.match(await detail.innerText(),/bindings import --review-digest/)
          assert(!((await detail.innerText()).includes('uncertainty resolve')))
        }
      }
    })
    return {actual:['partial','stale','evidence'],regression:'provenance-leak'}
  }),
  'saleor-dispatch':async()=>{
    const {archiveBytes,uncertainties,dispatchUncertainties,valueOperations,unresolvedResumes,...report} =
      await validateSaleor(undefined,bus.dispatch)
    // Compare the unchanged dispatch cohort to the original oracle. The
    // validator also checks every new observation and the original site set.
    const actual = {...report,uncertainties:dispatchUncertainties}
    return {actual,metrics:{archiveBytes,totalUncertainties:uncertainties,valueOperations,unresolvedResumes},regression:'stale-miss'}
  }
}
