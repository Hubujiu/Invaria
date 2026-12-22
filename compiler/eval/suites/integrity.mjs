import assert from 'node:assert/strict'
import { bus } from '../../commands/index.mjs'
import { ensure } from '../../core/util.mjs'
import { fixture } from '../../test/helpers.mjs'
import { sourceProblems } from '../audit.mjs'
import { checkDynamic } from './uncertainty-fidelity.mjs'
import { equivalent,pruned,staleIds,surfaces,isolated } from '../guards.mjs'
import { compare } from '../compare.mjs'

function mutation(code,run) {
  assert.throws(run,e=>e.code===code,'Mutation escaped: '+code)
  return {actual:code}
}
function source(file,body) {
  const [code] = sourceProblems(file,body)
  ensure(!code,code,file)
}
async function reflection(change,code) {
  const body = 'def call(obj, key):\n    return getattr(obj, key)()'
  return fixture({'src/a.py':body},async root=>{
    await bus.dispatch('sync',{},{root})
    const {facts} = await bus.dispatch('facts',{},{root})
    checkDynamic(facts,'reflection',2,body)
    change(facts)
    return mutation(code,()=>checkDynamic(facts,'reflection',2,body))
  })
}

export const cases = {
  'invent-call':()=>reflection(f=>f.calls.push({line:2,to:'src/a.py#call'}),'false-certainty'),
  'drop-uncertainty':()=>reflection(f=>f.uncertainties.splice(0),'missed-uncertainty'),
  'couple-plugin':()=>mutation('framework-coupling',()=>source('compiler/plugins/builtin/languages/a.mjs',
    "import { bind } from '../frameworks/foo.mjs'")),
  'expand-dirty':()=>mutation('budget-or-perf-regression',()=>pruned({parsedFiles:2,parsed:['a','b'],linkedKeys:0},'a')),
  'reorder-output':()=>mutation('incremental-drift',()=>equivalent([{name:'f',line:1}],[{line:1,name:'f'}],'wire')),
  'skip-stale':()=>mutation('stale-miss',()=>staleIds([],['unc_0123456789abcdef'])),
  'diverge-tools':()=>mutation('surface-parity-drift',()=>surfaces([...bus.describe(),{tool:'invaria_extra'}],bus.mcpTools())),
  'hardcode-domain':()=>mutation('domain-hardcoding',()=>source('compiler/web/map.js',"const name='库存'")),
  'overwrite-facts':()=>mutation('provenance-leak',()=>isolated('before','after',['static'])),
  'remove-case'() {
    const row = (id,actual,phase=0)=>({id:'suite/'+id,suite:'suite',phase,ok:true,actual})
    const capabilities = {commands:['sync','check'],operations:['op'],plugins:['plug'],rules:['rule']}
    const base = {schema:3,phase:5,inputs:'a'.repeat(64),capabilities,cases:[row('a',1),row('b',2,5)]}
    const candidate = {...base,capabilities:{...capabilities,commands:['sync']},cases:[row('a',3),row('c',5)]}
    const errors = compare(base,candidate)
    assert.deepEqual(errors.map(e=>e.code).sort(),['capability-removed','case-removed','static-precision-drop'])
    assert.deepEqual(compare(base,{...base,cases:[...base.cases,row('c',2)]}),[])
    assert(compare(base,{...base,cases:[...base.cases,base.cases[0]]}).some(e=>e.code==='duplicate-case'))
    const over = {...base,cases:base.cases.map(c=>({...c,overBudget:true}))}
    assert(!compare(base,over).length)
    assert.equal(compare(base,over,{enforceBudgets:true}).length,2)
    const early = {...base,phase:0,cases:[row('a',1)]}
    assert.deepEqual(compare(base,early,{phase:0}),[])
    assert(compare(base,early).some(e=>e.code==='case-removed'))
    assert(compare(base,{...base,schema:2}).some(e=>e.code==='invalid-evidence'))
    assert(compare(base,{...base,cases:[{...row('a',1),expected:'moved'}]}).some(e=>e.code==='oracle-changed'))
  }
}
