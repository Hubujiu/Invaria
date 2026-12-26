import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { run } from './helpers.mjs'
import { closure, pathFiles } from './closure.mjs'

const store='src/domain/store.js', app='src/app/service.js', api='src/domain/api.js', ui='src/ui/start.js'

function invoke(w,method,args,code=0) {
  const r=run(['src/cli.mjs',method,...args,'--root',w.root])
  assert.equal(r.status,code,r.stderr || r.stdout)
  assert.equal(code===2?r.stdout:r.stderr,'')
  return JSON.parse(code===2?r.stderr:r.stdout)
}

test('G04 dirty working tree and a PR-controlled policy, credentials, scripts and state never become authority',async t=>{
  const w=await closure(t,{git:true})
  const marker=join(w.dir,'executed')
  w.put('invaria.json',JSON.stringify({...w.trust,principals:{},rules:[]}))
  w.put('.invaria/approval.json','{"review":"confirmed"}')
  w.put('package.json',JSON.stringify({scripts:{prepare:'touch '+marker},main:'payload.js'}))
  w.put('payload.js',`import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(marker)},"bad")`)
  w.put(app,pathFiles[app].replace('domain/api','domain/store'))
  const head=w.commit()
  w.put(app,pathFiles[app])
  w.put('dirty.txt','keep')
  const fingerprint=()=>[w.git('rev-parse','HEAD'),w.git('status','--porcelain'),w.git('diff'),
    fs.readFileSync(join(w.root,'dirty.txt'),'utf8'),fs.readFileSync(join(w.state,'index.sqlite'))]
  const before=fingerprint()
  const args=[w.ref,head,'--policy',w.policy,'--bundle',w.bundle,'--digest',w.digest]
  const pr=invoke(w,'pr',args,1)
  assert.equal(pr.base.revision,w.ref)
  assert.equal(pr.head.revision,head)
  assert.equal(pr.previous.truth,'FALSE')
  assert.equal(pr.truth,'FALSE')
  assert.equal(pr.history,'verified-base')
  assert.equal(pr.rules.find(r=>r.ruleId==='owner').truth,'UNKNOWN')
  assert.equal(pr.rules.find(r=>r.ruleId==='facade').witnesses[0].file,app)
  assert.equal(pr.impact.certain.claims.length,3)
  assert(pr.impact.certain.claims.every(c=>c.after.status==='stale'))
  const delta=invoke(w,'impact',args)
  for (const [k,v] of Object.entries(pr.impact)) assert.deepEqual(delta[k],v)
  assert.equal(invoke(w,'pr',[w.ref,head],3).gaps[0].reason,'no-trusted-policy')
  for (const extra of [['--state',w.state],['--variant','default'],['--input','{"policy":"invaria.json"}']]) {
    invoke(w,'pr',[...args,...extra],2)
  }
  invoke(w,'pr',[w.ref,head,'--policy',join(w.root,'invaria.json')],2)
  invoke(w,'pr',[w.ref,head,'--policy',w.policy,'--bundle',w.bundle],2)
  invoke(w,'pr',[w.ref,head,'--policy',w.policy,'--digest',w.digest],2)
  invoke(w,'pr',[head,head,...args.slice(2)],2)
  assert(!fs.existsSync(marker))
  assert.deepEqual(fingerprint(),before)
})

test('G04 restore only the approved base, check the head with stale writes removed, keep the current state intact',async t=>{
  const w=await closure(t,{git:true})
  const args=['--policy',w.policy,'--bundle',w.bundle,'--digest',w.digest]
  w.put('README.md','No dependency')
  const safe=w.commit()
  const kept=invoke(w,'pr',[w.ref,...args],1)
  assert.equal(kept.head.revision,safe)
  assert.deepEqual(kept.impact.certain.claims,[])
  assert.equal(kept.rules.find(r=>r.ruleId==='owner').witnesses[0].claim,w.ids[1])
  assert.equal(invoke(w,'pr',[w.ref,safe,'--policy',w.policy],3).truth,'UNKNOWN')
  w.put(app,pathFiles[app].replace('k,1','k,2'))
  const edited=w.commit()
  const pr=invoke(w,'pr',[w.ref,edited,...args],3)
  assert.equal(pr.impact.certain.claims.length,3)
  assert.equal(pr.rules.find(r=>r.ruleId==='owner').truth,'UNKNOWN')
  assert.equal((await w.call('status',{view:w.view})).k,6)
  assert.equal((await w.call('knowledge')).items.length,1)
  w.pin({...w.trust,rules:w.trust.rules.filter(r=>r.kind!=='ownerWrite')})
  assert.equal(invoke(w,'pr',[w.ref,edited,'--policy',w.policy]).truth,'TRUE')
  invoke(w,'pr',[w.ref,edited,...args],2)
})

test('P03 certain edits and upstream reachability on both sides of a deletion',async t=>{
  const w=await closure(t,{approve:false})
  w.put(store,pathFiles[store].replace('return stock.size','return stock.size + 1'))
  const {impact:r}=await w.call('sync',{impact:true})
  assert.deepEqual(r.certain.files,[store])
  assert.deepEqual(r.certain.symbols.map(s=>[s.file,s.name,s.change]),[[store,'size','modified']])
  assert.deepEqual(r.certain.modules,['domain'])
  assert.deepEqual(r.certain.entities,[])
  assert.deepEqual(r.certain.rules,[])
  assert.deepEqual(r.possible.files,[app,api,ui])
  assert.deepEqual(r.possible.modules,['app','ui'])
  assert.deepEqual(r.possible.entrypoints,[api])
  assert.deepEqual(r.possible.via.map(v=>v.to),[api,store,app])
  fs.unlinkSync(join(w.root,store))
  const {impact:d}=await w.call('sync',{impact:true})
  assert.equal(d.certain.edits[0].change,'deleted')
  assert.deepEqual(d.certain.relinked,[api])
  assert.deepEqual(d.certain.entities,['stock'])
  assert.deepEqual(d.possible.files,[app,api,ui])
  assert(d.gaps.some(g=>g.reason==='unresolved-links'))
  w.put(store,pathFiles[store])
  const {impact:a}=await w.call('sync',{impact:true})
  assert.equal(a.certain.edits[0].change,'added')
  assert.deepEqual(a.certain.relinked,[api])
  assert.deepEqual(a.possible.files,[app,api,ui])
  const {impact:n}=await w.call('sync',{impact:true})
  assert.deepEqual(n.possible.files,[])
  assert.deepEqual(n.certain.files,[])
})

test('P03 include authorization withdrawals and policy rotation even with no source edits',async t=>{
  const w=await closure(t)
  const {impact:r}=await w.vote('claim revoke',w.owner,'withdraw',{id:w.ids[1],reason:'No longer valid',impact:true})
  assert.deepEqual(r.certain.files,[])
  assert.deepEqual(r.certain.claims.map(c=>c.after.status).sort(),['revoked','stale'])
  assert.deepEqual(r.certain.rules,[{id:'default/owner',before:'FALSE',after:'UNKNOWN'}])
  assert.deepEqual(r.possible.entities,['stock'])
  w.pin({...w.trust,principals:{}})
  const {impact:p}=await w.call('sync',{impact:true})
  assert(p.gaps.some(g=>g.reason==='previous-policy-unavailable'))
  assert(p.certain.claims.some(c=>c.after.status==='stale'))
  assert.deepEqual((await w.call('claim list',{active:true})).items,[])
})
