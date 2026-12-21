import {pythonFixture} from '../test/python-dispatch-cases.mjs'
// These fixtures are authored independently of the expected verdicts. Real
// code changes are compiled again. Only L1 changes share immutable L2 facts.
import { json } from '../snapshot.mjs'
import { compile } from '../model.mjs'
import { review } from '../pr.mjs'
import { checkout, direct, uncertain, relax } from '../test/fixture.mjs'
import { base, api, verifier, boundaries, trustedFixtures } from './stock/cases.mjs'
import { trustedNative } from './stock/native.mjs'

const policy=JSON.parse(base.policy)
const modify=(file,source)=>({...base,sources:{...base.sources,[file]:source}})
const edit=(file,from,to)=>modify(file,base.sources[file].replace(from,to))
const change=changes=>({...base,policy:json({...policy,...changes})})
const probe=source=>modify('src/orders/probe.ts',source)
const directWrite=modify(checkout,direct)
const allowance={...policy,dependencies:{ordering:{from:['orders'],only:['inventory']}}}
const strict=trustedFixtures()
const guarded=strict.build()
const signed=JSON.parse(guarded.policy)

function otherEntity() {
  const rules={modules:{ledger:'src/ledger',owner:'src/owner',orders:'src/orders'},
    entities:{a:{binding:'ledger#A',owner:'owner',public:['first']},
      b:{binding:'ledger#B',owner:'owner',public:['second']}}}
  return {policy:json(rules),sources:{
    'src/ledger/state.js':'export const A=new Map()\nexport const B=new Map()',
    'src/owner/api.js':"import {A,B} from '../ledger/state.js'\n"+
      'function helper(){ B.clear() }\nexport function first(){ A.clear(); helper() }\nexport function second(){ helper() }',
    'src/orders/main.js':"import {first,second} from '../owner/api.js'\nfirst(); second()"
  }}
}

export function* policies() {
  const good=compile(base)
  const project=fields=>compile(change(fields),good.facts)
  const entity=fields=>({entities:{stock:{...policy.entities.stock,...fields}}})
  yield ['public',good]
  yield ['direct',review(base,directWrite)]
  yield ['repair',review(directWrite,base)]
  yield ['dynamic',review(base,modify(checkout,uncertain))]
  yield ['relax-only',review(directWrite,{...directWrite,policy:relax(base.policy)})]
  yield ['clean-rule-edit',review(base,{...base,policy:relax(base.policy)})]
  yield ['invalid-proposal',review(base,{...base,policy:'{"entities":{}}'})]
  yield ['stricter-proposal',review(base,change(allowance))]
  yield ['private',compile(probe("import { hold } from '../inventory/balance.ts'\nhold('tea',1)"))]
  yield ['scope',compile(otherEntity())]
  yield ['lost-path',review(base,edit(api,'const accepted = hold(sku, qty)','const accepted = true'))]
  yield ['unowned',compile(modify('src/unknown/item.ts','export const n=1'))]
  yield ['empty',project({modules:{...policy.modules,inactive:'src/inactive'}})]
  yield ['binding',project(entity({binding:'ledger#missing'}))]
  yield ['entry',project(entity({public:['reserve','release','missing']}))]
  yield ['unclear-signature',project({...entity({public:['reserve','release','missing']}),
    contracts:{pin:{entry:'missing',entity:'stock',signature:'()'}}})]
  yield ['allow-list',project(allowance)]
  yield ['layers',project({layers:[['store'],['orders','catalog'],['ledger','payments'],['inventory']]})]
  const backEdge="import type { Receipt } from '../orders/type.ts'\nexport type Stored = Receipt"
  const cyclic=modify('src/ledger/bridge.ts',backEdge)
  cyclic.sources['src/orders/type.ts']="import type { Stored } from '../ledger/bridge.ts'\nexport type Receipt = { next?: Stored }"
  yield ['cycle',compile({...cyclic,policy:json({...policy,acyclic:true})})]
  yield ['typed-import',compile({...cyclic,policy:json({...policy,dependencies:boundaries.dependencies})})]
  yield ['read-allowed',compile({...base,sources:strict.build('order_read').sources})]
  yield ['no-proof',compile({...guarded,proofs:undefined},good.facts)]
  yield ['no-test',compile({...guarded,tests:{}},good.facts)]
  yield ['edited-test',compile({...guarded,tests:{[verifier]:'throw Error("Must never execute")'}},good.facts)]
  yield ['edited-source',compile({...guarded,sources:{...guarded.sources,'src/catalog/promo.ts':'export const promo = false'}})]
  yield ['edited-policy',compile({...guarded,policy:guarded.policy+'\n'},good.facts)]
  // A valid attestation for the negative control is not a successful test.
  const retry=strict.build('retry'), failed=compile(retry)
  const {subject}=failed.contracts[0].verification
  const bad=strict.proofs[subject]
  const forge=(key,proof)=>[key,compile({...retry,proofs:json({[subject]:proof})},failed.facts)]
  yield forge('rewritten-outcome',{...bad,results:bad.results.map(()=>'pass')})
  yield forge('partial',{...bad,results:bad.results.slice(0,-1)})
  yield forge('skipped',{...bad,results:bad.results.map(()=>'skip')})
  yield forge('substituted',strict.proofs[compile(guarded,good.facts).contracts[0].verification.subject])
  yield forge('invalid-shape',null)
  yield ['broken-proof',compile({...retry,proofs:'{'},failed.facts)]
  yield ['duplicate-proof',compile({...retry,proofs:`{"${subject}":{}, "${subject}":${json(bad)}}`},failed.facts)]
  yield ['waive-in-pr',review(guarded,{...retry,policy:json({...signed,contracts:undefined})})]
  const native=trustedNative()
  const baseBuild=native.build(),changed=native.build(true)
  const m=compile(changed)
  const primary=m.contracts[0].verification.subject,fast=m.variants[0].contracts[0].verification.subject
  const valid=native.proofs[primary]
  yield ['both-builds',compile(baseBuild)]
  yield ['single-build',compile({...changed,proofs:json({[primary]:valid})})]
  yield ['copied-build',compile({...changed,proofs:json({[primary]:valid,[fast]:valid})})]
  const original=native.proofs[fast]
  yield ['altered-measurement',compile({...changed,proofs:json({[primary]:valid,[fast]:{
    ...original,measurements:[null,[9,7]]}})})]
  const {measurements,...stripped}=original
  yield ['stripped-measurement',compile({...changed,proofs:json({[primary]:valid,[fast]:stripped})})]
  yield ['fast-debit',review(baseBuild,changed)]
  const dynamic=pythonFixture('alternatives')
  const proposed=JSON.parse(dynamic.policy)
  proposed.entities.stock.public.push('Hold')
  yield ['shared-lookup',review(dynamic,{...dynamic,policy:json(proposed)})]
  yield ['fast-repair',review(changed,baseBuild)]
}
