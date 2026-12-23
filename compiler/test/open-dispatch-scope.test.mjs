import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const app = 'src/app.ts', vault = 'src/vault.ts', audit = 'src/audit.ts'
const policy = {
  modules:{app,vault,audit},
  entities:{data:{owner:'vault',binding:'vault#rows',public:['save']},
    history:{owner:'audit',binding:'audit#changes',public:['record']}}
}
const files = {
  'invaria.json':policy,
  [vault]:'export const rows=new Map(); export function save(){rows.clear()}',
  [audit]:'export const changes=new Map(); export function record(){changes.clear()}'
}
const source = `import * as box from './vault'
import * as log from './audit'
import {save as write} from './vault'
function noop(){}
function idle(){}
function archive(){log.record()}
export function dispatch(k,preferLocal){return (preferLocal?noop:box[k])()}
export function mixed(k,preferLocal){return (preferLocal?archive:box[k])()}
export function closed(k){return (k?noop:idle)()}
export function parameter(cb){return cb()}
export function local(k,cb){return (k?noop:cb)()}
export function separate(k,cb){write();return (k?noop:cb)()}`
const trial = (code,check)=>fixture({...files,[app]:code},async(root,put)=>{
  const run = (name,args={})=>bus.dispatch(name,args,{root})
  await run('sync',{initFromRepo:true})
  const model = async()=>(await run('model')).model
  const lookup = async name=>(await model()).uncertainties.find(u=>u.enclosing===app+'#'+name)
  return check({run,model,lookup,put})
})

test('an open local alternative keeps the imported owner in review without inventing an edge',()=>trial(source,
  async({run,model,lookup})=>{
    const u = await lookup('dispatch')
    assert.equal(u.evidence.candidateSetClosed,false)
    assert.deepEqual(u.evidence.candidates.map(c=>c.symbolId),[app+'#noop'])
    assert.deepEqual(u.targetModules,['app','vault'])
    assert.deepEqual(u.entities,['data'])
    assert.equal(u.scope,'CRITICAL_PROTECTED')
    assert.equal(u.action,'block')
    assert.deepEqual((await lookup('mixed')).entities,['data','history'])
    const state = await model()
    assert(!state.calls.some(e=>e.from===u.enclosing))
    assert(state.entities.find(e=>e.id==='data').uncertainFrontiers.includes(u.id))
    for (const view of ['confirmed','possible']) {
      const result = await run('effects',{start:u.enclosing,kind:'write',view})
      assert.equal(result.truth,'unknown')
      assert.equal(result.total,0)
    }
    for (const name of ['closed','parameter','local','separate']) {
      const other = await lookup(name)
      assert.equal(other.scope,'INTERNAL_CONTAINED',name)
      assert.deepEqual(other.entities,[],name)
      assert.equal(other.action,'warn',name)
    }
    assert((await lookup('closed')).evidence.candidateSetClosed)
    assert((await lookup('parameter')).subject.parameter)
  }))

test('scope follows runtime imports across policy reloads, type-only edits and full rebuilds',()=>trial(source,
  async({run,lookup,put})=>{
    await run('policy import',{policy:{...policy,uncertainty:{INTERNAL_CONTAINED:'block',CRITICAL_PROTECTED:'warn'}}})
    const issue = await lookup('dispatch')
    assert.equal(issue.scope,'CRITICAL_PROTECTED')
    assert.equal(issue.scopeBeforeImports,'INTERNAL_CONTAINED')
    assert.equal(issue.action,'block')
    await run('policy import',{policy})
    for (const [code,expected] of [
      [source.replace('import * as box','import type * as box'),'INTERNAL_CONTAINED'],
      [source.replaceAll('box[k]','globalThis[k]'),'INTERNAL_CONTAINED'],
      [source,'CRITICAL_PROTECTED']
    ]) {
      put({[app]:code})
      await run('sync')
      const incremental = await lookup('dispatch')
      assert.equal(incremental.scope,expected)
      await run('sync',{full:true})
      assert.deepEqual(await lookup('dispatch'),incremental)
    }
  }))

test('named imports and assigned namespaces are scoped by their own declarations',()=>trial(
  `import {save as api} from './vault'
const events=require('./audit')
function noop(){}
export function named(k,local){return (local?noop:api[k])()}
export function assigned(k,local){return (local?noop:events[k])()}`,
  async({lookup})=>{
    assert.deepEqual((await lookup('named')).entities,['data'])
    assert.deepEqual((await lookup('assigned')).entities,['history'])
  }))

test('a type-only import is never a runtime owner for an unidentified dispatch',()=>trial(
  "import type * as info from './vault'; export function request(k){return globalThis[k]()}",
  async({lookup})=>{
    const u = await lookup('request')
    assert.equal(u.scope,'INTERNAL_CONTAINED')
    assert.deepEqual(u.targetModules,[])
    assert.deepEqual(u.entities,[])
  }))

test('a reviewed local target cannot turn the original owner assessment into static proof',()=>trial(
  "import * as box from './vault'; function noop(){}; export function request(k){return globalThis[k]()}",
  async({run,model,lookup})=>{
    const u = await lookup('request')
    assert.deepEqual(u.entities,['data'])
    await run('uncertainty resolve',{id:u.id,to:app+'#noop',rationale:'The requested handler is local'})
    const state = await model()
    const rule = state.reasoning.rules.find(r=>r.entity==='data' && r.rule==='OWNER_WRITE')
    assert.equal(rule.truth,'true')
    assert.equal(rule.staticTruth,'unknown')
    assert.deepEqual(rule.assumptions,[u.id])
    assert.deepEqual((await lookup('request')).entities,['data'])
  }))

test('a known external branch and a separate linked call cannot erase a computed import branch',()=>trial(
  `import {save as update} from './vault'
import * as journal from './audit'
function fallback(){}
export function external(flag,k){return (flag ? journal.record : update[k])()}
export function both(flag,k){update(); return (flag ? fallback : update[k])()}
export function mixed(flag,k){journal.record();return (flag ? fallback : update[k])()}
export function split(flag,k){(flag ? fallback : update[k])(); (flag ? fallback : journal[k])()}
export function nested(a,b,k){return (a ? fallback : b ? journal[k] : update[k])()}`,
  async({model,lookup})=>{
    for (const name of ['both','mixed']) {
      const u = await lookup(name)
      assert.deepEqual(u.entities,['data'],name)
      assert.equal(u.action,'block')
      assert.deepEqual(u.subject.dispatchFiles,[vault])
    }
    const external = await lookup('external')
    assert.deepEqual(external.entities,['data','history'])
    assert.equal(external.scope,'CRITICAL_PROTECTED')
    assert.deepEqual((await lookup('nested')).entities,['data','history'])
    const rows = (await model()).uncertainties.filter(u=>u.enclosing===app+'#split' && u.subject.kind==='call')
    assert.deepEqual(rows.map(u=>u.entities),[['data'],['history']])
  }))

test('an external unprotected candidate does not exclude an unresolved protected import',()=>fixture({
  ...files,'src/helpers.ts':'export function safe(){}',
  'invaria.json':{...policy,modules:{...policy.modules,helpers:'src/helpers.ts'}},
  [app]:"import {safe} from './helpers'; import * as vault from './vault'; export function call(k,p){return (p?safe:vault[k])()}"
},async root=>{
  await bus.dispatch('sync',{initFromRepo:true},{root})
  const {model} = await bus.dispatch('model',{},{root})
  const [u] = model.uncertainties
  assert.deepEqual(u.entities,['data'])
  assert.equal(u.action,'block')
  assert.equal(u.scopeBeforeImports,'CROSS_BOUNDARY')
  assert(!model.calls.some(e=>e.from===u.enclosing))
}))
