import test from 'node:test'
import assert from 'node:assert/strict'
import { review } from '../pr.mjs'
import { selectVariant, verdict } from '../verdict.mjs'
import { sarif } from '../report.mjs'
import { navigatorFor } from '../query.mjs'
import path from 'node:path'
import { root } from './fixture.mjs'
import { json, snapshot } from '../snapshot.mjs'
import { api, base } from '../eval/stock/cases.mjs'
import { switchBuild, buildChanges, privateReference } from './policy-builds.mjs'

test('a private function address crosses the owner boundary even without a call or write',()=>{
  const [before,proposed]=privateReference()
  const model=review(before,proposed)
  const file='src/catalog/table.c',target='src/inventory/hold.c#Inspect'
  assert.deepEqual(model.diagnostics.map(d=>[d.rule,d.variant,d.file,d.line,d.column]),
    [['PRIVATE_ENTRY','fast',file,6,6]])
  const [issue]=model.diagnostics
  assert.deepEqual(model.pr.retained,[issue])
  assert.deepEqual(model.pr.patches,[])
  assert.deepEqual(model.pr.policy.candidate,[])
  assert.deepEqual(model.pr.policy.effects.examples,[issue.id])
  assert(model.pr.policy.requiresApproval)
  assert.equal(verdict(model).exit,1)
  const fast=selectVariant(model,'fast')
  const [ref]=navigatorFor(fast).refs({target,kind:'reference'}).rows
  assert.deepEqual([ref.file,ref.findings],[file,[issue.id]])
  assert(!fast.facts.calls.some(c=>c.file===file))
  assert(fast.edges.flatMap(e=>e.evidence).some(e=>e.kind==='reference'&&e.diagnostic===issue.id))
  const fixed=review(before,{...before,sources:{...before.sources,[file]:before.sources[file].replace('{Inspect}','{Quote}')}})
  assert.equal(verdict(fixed).exit,0)
  assert.deepEqual(fixed.pr.fixed,[issue])
})

test('an explicit private import and a stored writer address do not duplicate the surface violation',()=>{
  const file='src/orders/dispatch.ts'
  const src="import {hold} from '../inventory/balance.ts'\nexport const handlers=[hold]"
  const model=review(base,{...base,sources:{...base.sources,[file]:src}})
  assert.deepEqual(model.diagnostics.map(d=>[d.rule,d.line]),[['PRIVATE_ENTRY',1],['UNCERTAIN',2]])
  assert(!model.facts.calls.some(c=>c.file===file))
})

test('a callback and a return call form a cycle only within the active build',()=>{
  const [,input]=privateReference()
  const hold='src/inventory/hold.c'
  const sources={...input.sources,[hold]:input.sources[hold].replace('int Inspect(',`int Available(int);
#if FAST
int Inspect(int sku, int qty) { return qty > 0 ? Available(sku) : 0; }
#else
int Inspect(`).replace('int Quote(','#endif\nint Quote(')}
  const policy=json({...JSON.parse(input.policy),acyclic:true,
    layers:[['orders'],['catalog'],['inventory'],['ledger']],
    dependencies:{onlyLedger:{from:['inventory'],only:['ledger']},noCatalog:{from:['inventory'],deny:['catalog']}}})
  const head={...input,sources}
  const model=review({...head,policy},head)
  const rows=model.diagnostics
  assert.deepEqual(model.checks.map(c=>[c.id,c.findings]),[['default',0],['fast',4]])
  assert.deepEqual(rows.map(d=>d.dependency.rule??d.rule).sort(),['CYCLE','LAYER','noCatalog','onlyLedger'])
  assert.deepEqual(rows.find(d=>d.rule==='CYCLE').dependency.path.map(s=>[s.from,s.to,s.via]),[
    ['catalog','inventory','reference'],['inventory','catalog','call']])
  assert.deepEqual(model.pr.retained,rows)
  assert.deepEqual(model.pr.policy.candidate,[])
  assert.equal(model.pr.policy.effects.baselineOnly,4)
  assert.equal(verdict(model).exit,1)
})

test('same fingerprint at a different HEAD location retains both build findings and their provenance',()=>{
  const [before,after]=buildChanges['moved-write']()
  const model=review(before,after)
  const nav=navigatorFor(model),page=nav.changes({policy:true})
  const [trusted,proposed]=nav.findings().rows
  assert.deepEqual([trusted.origin,trusted.line,proposed.origin,proposed.line],['trusted',9,'proposal',6])
  assert.notEqual(trusted.id,proposed.id)
  assert.equal(nav.explain({id:proposed.id}).at.line,6)
  assert.deepEqual([page.baselineOnly,page.examples,page.exit,page.requiresApproval],[1,[trusted.id],1,true])
  const results=sarif(model).runs[0].results.filter(r=>r.ruleId==='OWNER_WRITE')
  assert.deepEqual(results.map(r=>[r.properties.scope,r.locations[0].physicalLocation.region.startLine]),
    [['trusted',9],['proposal',6]])
  assert.deepEqual(review(before,after,{incremental:false}),model)
})

test('removing the first of two writes preserves the later shared occurrence',()=>{
  const [single,both]=switchBuild(f=>({[f.file]:f.source.replace('#if FAST\n',
    '#if FAST\n    DEBIT(sku, 1);\n#endif\n    DEBIT(sku, 2);\n#if FAST\n')}))
  const model=review(both,single),[first,second]=model.diagnostics
  assert.deepEqual([first.line,second.line],[6,8])
  assert.deepEqual(model.pr.policy.candidate,[second])
  assert.deepEqual(model.pr.policy.effects.examples,[first.id])
  const reverse=review(single,both)
  assert.deepEqual(reverse.pr.policy.candidate[1],reverse.diagnostics[0])
  assert.equal(reverse.pr.policy.effects.baselineOnly,0)
  assert.deepEqual(navigatorFor(reverse).findings().rows.map(r=>[r.origin,r.line]),[['trusted',8],['proposal',6]])
})

test('a policy-only build switch losing a proven write path blocks and still requires approval',()=>{
  const [before,after]=buildChanges['lost-build-path']()
  const model=review(before,after)
  assert.deepEqual([model.diagnostics,model.pr.patches],[[],[]])
  assert.deepEqual(model.pr.policy.candidate.map(d=>[d.rule,d.line]),[['LOST_WRITE_PATH',14]])
  const page=navigatorFor(model).changes({policy:true})
  assert.deepEqual([page.exit,page.requiresApproval],[1,true])
})

test('reordered public entries keep history by name, including entries that never wrote',()=>{
  const source=base.sources[api].replace('  restore(receipt.sku, receipt.qty)\n','')
  const before={...base,sources:{...base.sources,[api]:source}}
  const policy=JSON.parse(base.policy)
  policy.entities.stock.public.reverse()
  const head={...before,policy:json(policy)}
  const unchanged=review(before,head)
  assert.deepEqual(unchanged.pr.policy.candidate,[])
  assert.equal(navigatorFor(unchanged).changes({policy:true}).exit,3)
  const after={...head,sources:{...head.sources,[api]:source.replace('const accepted = hold(sku, qty)','const accepted = true')}}
  const model=review(before,after)
  assert.deepEqual(model.diagnostics.map(d=>[d.rule,d.line]),[['LOST_WRITE_PATH',5]])
  assert.deepEqual(model.pr.policy.candidate,model.diagnostics)
  assert.equal(model.pr.policy.effects.baselineOnly,0)
})

test('new proposal diagnostics can be filtered by entity without granting routes',()=>{
  const policy=JSON.parse(base.policy)
  policy.entities.audit={binding:'ledger#missing',owner:'inventory',public:['release']}
  const nav=navigatorFor(review(base,{...base,policy:json(policy)}))
  const [row]=nav.findings({entity:'audit'}).rows
  assert.deepEqual([row.origin,row.entity,row.rule],['proposal','audit','BINDING'])
  assert.equal(nav.explain({id:row.id}).trustedOwner,undefined)
  assert.throws(()=>nav.findings({entity:'typo'}),/Unknown entity/)
  assert.throws(()=>nav.route({entity:'audit'}))
})

test('relabelling a private reflection candidate does not clear or duplicate the unresolved site',()=>{
  const input=snapshot(path.join(root,'examples/polyglot/python'))
  const file='src/orders/checkout.py'
  const src='import inventory.api as api\ndef go(sku):\n    return getattr(api,"Reserve" if sku else "Hold")("tea",1)\n'
  const before={...input,sources:{...input.sources,[file]:src}}
  const policy=JSON.parse(before.policy)
  policy.entities.stock.public.push('Hold')
  const model=review(before,{...before,policy:json(policy)})
  const [trusted]=model.diagnostics,[proposed]=model.pr.policy.candidate
  assert.deepEqual([trusted.rule,proposed.rule],['UNRESOLVED','UNRESOLVED'])
  assert.equal(proposed.id,trusted.id)
  assert.equal(trusted.proof.candidates[0].surface,'private')
  assert.equal(proposed.proof.candidates[0].surface,'entry')
  assert.equal(model.pr.policy.effects.baselineOnly,0)
  assert.equal(navigatorFor(model).findings().total,1)
})
