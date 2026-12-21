import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {handleFixture,client} from './handle-cases.mjs'
import {snapshot} from '../snapshot.mjs'
import {review} from '../pr.mjs'
import {compile} from '../model.mjs'
import {navigatorFor} from '../query.mjs'
import {verdict} from '../verdict.mjs'
import {sarif} from '../report.mjs'
import {route} from '../route.mjs'

function inputFor(t,transform=s=>s) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-handles-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const {policy,guide,sources,cases}=handleFixture()
  for(const [name,text] of Object.entries({...sources,'invaria.json':policy,'guide.json':guide})) {
    fs.mkdirSync(path.dirname(path.join(dir,name)),{recursive:true})
    fs.writeFileSync(path.join(dir,name),text)
  }
  const lines=sources[client].split('\n')
  return (...ids)=>{
    const methods=ids.flatMap(id=>{
      const {start,end}=cases.find(c=>c.id===id)
      return lines.slice(start-1,end)
    })
    fs.writeFileSync(path.join(dir,client),transform([...lines.slice(0,cases[0].start-1),...methods,'}',''].join('\n')))
    return snapshot(dir)
  }
}

test('a confirmed method-handle path and a reflected stock write remain distinct through PR and repair',t=>{
  const get=inputFor(t)
  const before=get('flexible'),after=get('flexible','variableWrite')
  const good=compile(before)
  assert.equal(verdict(good).exit,0)
  assert.match(route(good,'stock','Reserve'),/CALL src\/orders\/Checkout\.java:9 \[reflection inventory\.Api\.Reserve/)
  const model=review(before,after)
  assert.equal(verdict(model).exit,1)
  assert.deepEqual(model.diagnostics.map(d=>[d.rule,d.line,d.column]),[['OWNER_WRITE',14,9]])
  const result=sarif(model).runs[0].results[0]
  assert.equal(result.baselineState,'new')
  assert.equal(result.locations[0].physicalLocation.region.startLine,14)
  assert.equal(model.facts.accesses.find(a=>a.file===client&&a.kind==='write').proof.detail,'ledger.Data.Stock')
  const fixed=review(after,before)
  assert.equal(verdict(fixed).exit,0)
  assert.deepEqual(fixed.pr.fixed,model.pr.added)
})

test('method-handle choices surface through possible impact without contaminating confirmed reachability',t=>{
  const get=inputFor(t)
  const model=compile(get('finiteName','finiteReceiver','sharedReceiver','openReceiver'))
  const nav=navigatorFor(model)
  const target='src/inventory/Api.java#Reserve'
  const candidates=nav.impact({target,possible:true})
  // One direct candidate and one from Guard.apply calling Reserve.
  assert.equal(candidates.total,2)
  assert.deepEqual(candidates.rows[0].targets,[target])
  assert.deepEqual(candidates.rows[1].targets,['src/inventory/Guard.java#apply'])
  assert(!nav.impact({target}).rows.some(row=>row.from===client+'#finiteName'))
  assert.deepEqual(model.facts.calls.filter(x=>x.file===client).map(x=>x.to),['src/inventory/Worker.java#apply'])
  const why=nav.explain({id:candidates.rows[0].id})
  assert.equal(why.classification,'unknown')
  const proof=why.rows[0].proof
  assert.equal(proof.origin.line,8)
  assert.deepEqual(proof.candidates.map(c=>c.surface),['private','entry'])
  assert.equal(verdict(model).exit,1)
})

test('a nested call inside unresolved reflection cannot be folded into its lookup',t=>{
  const get=inputFor(t,code=>code.replace('System.getProperty("stock.method","Reserve")','pick(sku)')
    .replace(/}\n$/, '    static String pick(String sku) { ledger.Data.Stock.clear(); return sku; }\n}\n'))
  const m=compile(get('dynamicName'))
  assert.deepEqual(m.diagnostics.map(d=>d.rule),['UNRESOLVED','OWNER_WRITE'])
  assert(m.facts.calls.some(c=>c.from===client+'#dynamicName' && c.to===client+'#pick'))
})

test('public reflective lookup, virtual overrides, hidden statics and pre-bound receivers retain actual targets',t=>{
  const expected={interfaceMethod:'Worker#apply',inheritedMethod:'Worker#apply',reflectedOverride:'Guard#apply',
    sharedMethod:'Worker#apply',abstractUnreflect:'Guard#apply',inheritedHandle:'Worker#apply',lookupBind:'Worker#apply',
    bindOverride:'Guard#apply',bindArgument:'Guard#apply',genericMethod:'Worker#apply',genericInsertion:'Worker#apply',
    inheritedStatic:'Worker#debit',hiddenStatic:'Guard#debit',staticHandle:'Worker#debit',listDescriptor:'Api#Reserve'}
  const m=compile(inputFor(t)(...Object.keys(expected),'unreflectRead','unreflectWrite','unreflectVarWrite'))
  const uses=m.facts.calls.filter(c=>c.file===client)
  assert.equal(uses.length,Object.keys(expected).length)
  for(const [i,call] of uses.entries()) {
    const [name,target]=Object.entries(expected)[i]
    assert.equal(call.from,client+'#'+name)
    assert.equal(call.to,'src/inventory/'+target.replace('#','.java#'))
    assert.equal(call.proof.kind,'reflection')
    assert.equal(m.diagnostics.some(d=>d.line===call.line && d.rule==='PRIVATE_ENTRY'),name!=='listDescriptor')
  }
  const nav=navigatorFor(m)
  const writes=nav.refs({target:'stock',kind:'write',module:'orders'})
  assert.deepEqual(writes.rows.map(r=>r.from),['unreflectWrite','unreflectVarWrite'].map(id=>client+'#'+id))
  assert.deepEqual(writes.rows.flatMap(r=>r.findings),m.diagnostics.filter(d=>d.rule==='OWNER_WRITE').map(d=>d.id))
  assert.equal(m.diagnostics.length,uses.length-1+2)
})

test('method selection never commits an open call, invalid bridge cast, missing declaration or mutated descriptor',t=>{
  const wrongOverload=code=>code.replace('boolean.class,List.of(', 'boolean.class,(Class<?>)(Object)List.of(')
    .replace('Class<?>[] p={String.class,int.class};','Class<?>[] p=(Class<?>[])(Object)new Object[]{String.class,int.class};')
    .replace('"Hold",String.class,int.class','"Reserve",(Class<?>[])(Object)new Object[]{String.class,int.class}')
  const m=compile(inputFor(t,wrongOverload)('conditionalMethod','bindAlternatives','openMethod','openBound','declaredInherited',
    'wrongReceiver','genericWrongKey','genericHandleWrongKey','genericInsertionWrongKey','inheritedMismatch',
    'bindMismatch','unreflectMissing','unreflectMismatch','listDescriptorChanged','listDescriptor','arrayDescriptor','unreflect'))
  assert(m.diagnostics.every(d=>d.rule==='UNRESOLVED'))
  assert.equal(m.diagnostics.length,20)
  assert(!m.facts.calls.some(c=>c.file===client))
  assert(!m.facts.accesses.some(c=>c.file===client))
  const nav=navigatorFor(m)
  const target='src/inventory/Worker.java#apply'
  assert.equal(nav.refs({target,kind:'call',module:'orders'}).total,0)
  assert.equal(nav.impact({target,possible:true}).total,2)
  const alternatives=m.diagnostics.filter(d=>d.proof?.candidates)
  assert.equal(alternatives.length,2)
  for(const d of alternatives)assert.deepEqual(d.proof.candidates.map(c=>c.target),['src/inventory/Guard.java#apply',target])
})
