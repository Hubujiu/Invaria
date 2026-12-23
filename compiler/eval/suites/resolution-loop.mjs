import { staleIds,isolated } from '../guards.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bus } from '../../commands/index.mjs'
import { fixture, repo } from '../../test/helpers.mjs'
import { digest } from '../../core/util.mjs'

export const dynamicSource = "import * as inventory from '../inventory/api.ts'\nexport function Checkout(op:string) { return inventory[op]('a',1) }\n"
const source = 'src/orders/checkout.ts'
const owner = 'src/inventory/api.ts'
const entry = owner+'#Reserve'
const binding = 'src/ledger/data.ts#Stock'
const api = root => (name,args = {},actor='human') => bus.dispatch(name,args,{root,actor})

export const cases = {
  'c-callbacks':()=>fixture({
    'src/codec/pump.c':[
      'typedef int (*callback)(const unsigned char *, unsigned);','struct stream { callback emit; };',
      'int pump(struct stream *s, const unsigned char *buf, unsigned len){','  return s->emit(buf, len);','}'
    ].join('\n'),
    'src/parser/walk.c':'void visit(void){}\nvoid walk(int flag, void (*cb)(void)){\n  if (flag) cb = visit;\n  cb();\n}'
  },async root=>{
    const run = api(root)
    assert.equal((await run('sync')).verdict,'pass')
    const {model} = await run('model')
    assert.deepEqual(model.calls,[])
    const actual = model.uncertainties.map(u=>[u.site.file,u.site.line,u.kind])
    assert.deepEqual(actual,[['src/codec/pump.c',4,'dynamic-dispatch'],
      ['src/parser/walk.c',3,'callback-escape'],['src/parser/walk.c',4,'dynamic-dispatch']])
    assert(model.uncertainties.every(u=>u.scope==='INTERNAL_CONTAINED' && u.action==='warn'))
    return {actual,regression:'false-certainty'}
  }),
  'large-candidate-drift':()=>fixture('polyglot/typescript',async (root,put)=>{
    const run = api(root)
    const original = fs.readFileSync(path.join(root,owner),'utf8')
    const wide = original+Array.from({length:18},(_,i)=>'\nexport function item'+i+'(){}').join('')
    put({[source]:dynamicSource,[owner]:wide})
    await run('sync',{initFromRepo:true})
    const {id} = (await run('uncertainties')).items[0]
    const {evidence} = (await run('uncertainty inspect',{id})).uncertainty
    assert.equal(evidence.candidates.length,16)
    assert(!evidence.candidateSetClosed)
    await run('uncertainty dismiss',{id,rationale:'Checked all exports including those beyond the visible list'})
    put({[owner]:wide.replace('item17','changed')})
    staleIds((await run('sync')).stale,[id])
    const now = (await run('uncertainty inspect',{id})).uncertainty
    assert.deepEqual(now.evidence.candidates,evidence.candidates)
    assert.notEqual(now.evidence.setDigest,evidence.setDigest)
    assert.equal(now.status,'stale')
  }),
  lifecycle:() => fixture('polyglot/typescript',async (root,put)=>{
    put({[source]:dynamicSource})
    const run = api(root)
    const {verdict,factsSha,generationId} = await run('sync',{initFromRepo:true})
    assert.equal(verdict,'blocked')
    const raw = digest((await run('facts')).facts)
    const {items} = await run('invaria_uncertainties',{status:'pending',scope:'CRITICAL_PROTECTED'})
    assert.equal(items.length,1)
    const id = items[0].id
    const {uncertainty,code,boundary} = await run('invaria_uncertainty_inspect',{id})
    assert(code.source.includes('inventory[op]'))
    assert.equal(boundary.entities[0].binding,binding)
    assert.deepEqual(uncertainty.evidence.candidates.map(c=>c.name),['Reserve','Hold'])
    const {model} = await run('model')
    assert.equal(model.entities[0].proofs[0].uncertainFrontier,true)
    const before = await run('trace',{start:'Checkout',end:'stock'})
    assert(!before.connected && before.uncertainFrontiers.includes(id))
    const rationale = 'Checked the statically declared targets'
    const change = async (name,params={},actor='ai')=>{
      const response = await run('uncertainty '+name,{id,rationale,...params},actor)
      assert.equal(response.generationId,response.previousGenerationId+1)
      assert.equal(response.factsSha,factsSha)
      assert.equal(digest((await run('facts')).facts),raw,'decision-polluted-l2')
      return response
    }
    await assert.rejects(change('resolve',{to:'missing'}),{code:'INVALID_RESOLUTION'})
    await assert.rejects(change('resolve',{to:entry,actor:'human'}),{code:'INVALID_ACTOR'})
    await assert.rejects(change('resolve',{to:entry,codeDigest:'wrong'}),{code:'GENERATION_CHANGED'})
    const ok = await change('resolve',{generationId,to:entry,confidence:'high',actorId:'reviewer'})
    assert.equal(ok.verdict,'pass')
    const path = await run('trace',{start:'Checkout',end:'stock'})
    isolated(raw,digest((await run('facts')).facts),path.items.map(i=>i.provenance))
    await assert.rejects(change('dismiss'),{code:'INVALID_TRANSITION'})
    await assert.rejects(change('reopen',{generationId}),{code:'GENERATION_CHANGED'})
    for (const [params,rule,actor] of [[{to:owner+'#Hold'},'PRIVATE_ENTRY','ai'],[{binding,kind:'write'},'OWNER_WRITE','human']]) {
      await change('reopen')
      if (actor==='human') await assert.rejects(change('resolve',params,'ai'),{code:'HUMAN_REQUIRED'})
      assert.equal((await change('resolve',params,actor)).verdict,'blocked')
      const d = (await run('findings',{rule})).items[0]
      assert.equal(d.provenance,actor)
      assert.equal(d.uncertaintyId,id)
    }
    await change('reopen')
    await change('confirm-risk')
    const risks = await run('findings',{rule:'CONFIRMED_RISK'})
    assert.equal(risks.total,1)
    const edge = (await run('projection')).projection.topology.edges.find(e=>e.uncertaintyId===id)
    assert.equal(edge.kind,'uncertainty')
    assert.equal(edge.diagnostic,risks.items[0].id)
    assert.equal(edge.provenance,'ai')
    await change('reopen')
    await change('dismiss')
    assert(!(await run('trace',{start:'Checkout',end:'stock'})).connected)
    await change('reopen')
    await change('escalate')
    await assert.rejects(change('dismiss'),{code:'HUMAN_REQUIRED'})
    await change('resolve',{to:entry},'human')
    assert.equal((await run('route',{entity:'stock',caller:'Checkout'})).incoming[0].provenance,'human')
    put({[source]:dynamicSource.replace("('a',1)","('b',2)")})
    const stale = await run('sync')
    staleIds(stale.stale,[id])
    assert.equal(stale.verdict,'blocked')
    assert(!(await run('trace',{start:'Checkout',end:'stock'})).connected)
    assert.equal((await run('uncertainty inspect',{id})).uncertainty.resolution.staleReason,'code-changed')
    put({[source]:dynamicSource.replace('[op]','.Reserve')})
    assert.deepEqual((await run('sync')).archived,[id])
    const history = await run('uncertainty history',{id,limit:50})
    assert.equal(history.items.at(-1).status,'archived')
    assert.equal((await run('uncertainties')).total,0)
    return {actual:history.items.map(r=>r.status),regression:'resolution-regression'}
  }),
  'evidence-drift':() => fixture('polyglot/typescript',async (root,put)=>{
    const run = api(root)
    put({[source]:dynamicSource})
    await run('sync',{initFromRepo:true})
    const {id} = (await run('uncertainty list')).items[0]
    await run('uncertainty resolve',{id,rationale:'API call',to:entry})
    put({[source]:'\n'+dynamicSource})
    assert.deepEqual((await run('sync')).stale,[])
    const old = fs.readFileSync(path.join(root,owner),'utf8')
    put({[owner]:'\n'+old})
    const moved = await run('sync')
    assert.deepEqual(moved.stale,[])
    assert.equal(moved.builds[0].stats.parsedFiles,1)
    assert.equal((await run('uncertainty inspect',{id})).uncertainty.evidence.candidates[0].line,5)
    assert.equal(moved.factsSha,(await run('sync',{full:true})).factsSha)
    put({[owner]:old+'\nexport function other(){}\n'})
    assert.deepEqual((await run('sync')).stale,[id])
    assert.equal((await run('uncertainty inspect',{id})).uncertainty.resolution.staleReason,'evidence-changed')
    await run('uncertainty resolve',{id,rationale:'same target',to:entry})
    put({[owner]:old.replace('qty: number','qty: string')+'\nexport function other(){}\n'})
    assert.deepEqual((await run('sync')).stale,[id])
    return {actual:['unchanged','evidence-changed','signature-changed'],regression:'stale-miss'}
  }),
  'protected-scope':() => fixture('polyglot/typescript',async (root,put)=>{
    const run = api(root)
    put({
      [source]:dynamicSource,
      'src/inventory/visit.ts':'export function each(cb:()=>void){ cb() }',
      'src/catalog/index.ts':"import * as peer from '../orders/helper.ts'\nexport function f(key:string){ peer[key]() }",
      'src/orders/helper.ts':'export function work(){}',
      'src/orders/other.unknown':'no parser'
    })
    await run('sync',{initFromRepo:true})
    const {items} = await run('uncertainties')
    const scopes = Object.fromEntries(items.map(u=>[u.site.file,[u.scope,u.action]]))
    assert.deepEqual(scopes[source],['CRITICAL_PROTECTED','block'])
    assert.deepEqual(scopes['src/inventory/visit.ts'],['INTERNAL_CONTAINED','warn'])
    assert.deepEqual(scopes['src/catalog/index.ts'],['CROSS_BOUNDARY','review'])
    assert.deepEqual(scopes['src/orders/other.unknown'],['INACTIVE_OR_UNMODELED','warn'])
    const update = await run('policy set-rule',{type:'uncertainty',id:'CRITICAL_PROTECTED',value:'warn'})
    assert.equal(update.verdict,'review')
    return {actual:scopes,regression:'scope-regression'}
  }),
  'local-parameter':async ()=>{
    const actual = {}
    for (const [language,file,code] of [
      ['typescript',source,"import { Reserve } from '../inventory/api.ts'\nexport function Checkout(){return Reserve('x',1)}\nexport function visit(cb:()=>void){cb()}"],
      ['python','src/orders/checkout.py',"from inventory.api import Reserve\ndef Checkout(): return Reserve('x',1)\ndef visit(cb): cb()"]
    ]) await fixture('polyglot/'+language,async (root,put)=>{
      put({[file]:code})
      const run = api(root)
      assert.equal((await run('sync',{initFromRepo:true})).verdict,'pass')
      const {model} = await run('model')
      assert(model.calls.some(c=>c.file===file && c.to.endsWith('#Reserve')))
      const u = model.uncertainties.find(u=>u.enclosing.endsWith('#visit'))
      assert.equal(u.kind,'dynamic-dispatch')
      assert.equal(u.scope,'INTERNAL_CONTAINED')
      assert.deepEqual(u.entities,[])
      actual[language] = [u.scope,u.action]
    })
    return {actual,regression:'scope-regression'}
  },
  'policy-rules':() => fixture('polyglot/typescript',async (root,put)=>{
    const run = api(root)
    await run('sync',{initFromRepo:true})
    const { policy } = await run('policy show')
    put({'invaria.json':'invalid ignored on ordinary sync'})
    assert.equal((await run('sync')).verdict,'pass')
    assert.deepEqual((await run('policy show')).policy,policy)
    await run('policy export',{file:'copy.json'})
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'copy.json'))),policy)
    await run('policy import',{file:'copy.json'})
    await assert.rejects(run('policy set-module',{id:'alias',path:'src/ledger'}),{code:'INVALID_POLICY'})
    put({
      'src/ledger/back.ts':"import {Checkout} from '../orders/checkout.ts'\nexport function use(){return Checkout('x',0)}",
      'src/inventory/other.ts':"import {Stock,Other} from '../ledger/data.ts'\nexport function Ship(){ Stock.set('x',1); Other.set('y',0) }",
      'src/ledger/data.ts':'export const Stock = new Map<string,number>()\nexport const Other = new Map<string,number>()\n'
    })
    await run('sync')
    const current = (await run('status')).factsSha
    await run('policy set-entity',{id:'other',owner:'inventory',binding:'ledger#Other',public:['Ship']})
    for (const [type,id,value] of [
      ['acyclic',undefined,true],['layers',undefined,[['orders','catalog'],['inventory'],['ledger']]],
      ['contracts','quantity',{entity:'stock',entry:'Reserve',signature:'(): number'}],
      ['dependencies','blocked',{from:['orders'],deny:['inventory']}]
    ]) await run('policy set-rule',{type,value,...(id && {id})})
    const {model} = await run('model')
    const rules = [...new Set(model.diagnostics.map(d=>d.rule))]
    for (const name of ['DEPENDENCY','CYCLE','LAYER','SIGNATURE','ENTRY_SCOPE']) assert(rules.includes(name),name)
    assert.equal((await run('status')).factsSha,current)
    return {actual:rules.sort(),regression:'policy-regression'}
  }),
  'self-analysis':() => fixture({},async (root,put)=>{
    for (const file of ['compiler','invaria.json']) fs.cpSync(path.join(repo,file),path.join(root,file),{recursive:true})
    const run = api(root)
    const r = await run('sync',{src:'compiler',initFromRepo:true})
    const {items} = await run('findings',{action:'block'})
    assert.deepEqual(items,[])
    const sample = 'compiler/ops/l2/violation.mjs'
    put({[sample]:"import {bind} from '../l1/bindings.mjs'\nimport {DatabaseSync} from 'node:sqlite'",
      'compiler/plugins/builtin/languages/bad.mjs':"import {method} from '../frameworks/lift.mjs'"})
    await run('sync')
    const violations = await run('findings',{rule:'DEPENDENCY'})
    assert.equal(violations.total,3)
    return {actual:{blocked:items.length,mutations:violations.total},metrics:{files:r.builds[0].stats.parsedFiles,verdict:r.verdict}}
  })
}
