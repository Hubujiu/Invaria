import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const caller = 'src/start.ts', patch = 'src/patch.ts', data = 'src/data.ts'
const first = data+'#first', second = data+'#second', target = caller+'#run'
const base = {
  [data]:'export const first=new Map(), second=new Map(), other=new Set()',
  'src/forward.ts':"export { change as patch } from './patch'",
  [patch]:'export function change(x){}',
  [caller]:`import {first,second,other} from './data'
import {patch} from './forward'
function pass(left,right){patch(right)}
export function run(){
  pass(second,first)
  first.get('k')
  first.set('k',2)
  second.get('k')
  other.has(1)
}`
}
const exercise = (source,check)=>fixture({...base,...source},async(root,put)=>{
  const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  async function scan(full=false) {
    const {factsSha,stale} = await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    const changed = facts.uncertainties.filter(u=>u.reason.code==='METHOD_REPLACED')
    const staticUses = facts.accesses.filter(a=>a.from===target).map(a=>[a.binding,a.method])
    return {factsSha,changed,staticUses,stale}
  }
  await check({run,put,scan})
})
const all = [[first,'get'],[first,'set'],[second,'get'],[data+'#other','has']]

test('replacement follows only the matching receiver through a barrel and two argument positions',()=>
  exercise({},async({put,scan,run})=>{
    assert.deepEqual((await scan()).staticUses,all)
    for (const statement of [
      'x.get=answer', 'const a=x; a.get=answer', "Object.defineProperty(x,'get',{})",
      "Reflect.deleteProperty(x,'get')", "let a=x; Object.assign(a,{get:answer})"
    ]) {
      put({[patch]:'export function change(x){'+statement+'}'})
      const {changed,staticUses,factsSha} = await scan()
      assert.deepEqual(staticUses,all.slice(1),statement)
      assert.equal(changed.length,1)
      const [u] = changed
      assert.equal(u.enclosing,target)
      assert.equal(u.reason.expression,"first.get('k')")
      assert.equal(u.subject.receiverSymbol,first)
      assert.equal(u.subject.kind,'call')
      assert.equal(u.evidence.candidateSetClosed,false)
      assert.equal(u.evidence.flow.steps[0].kind,'replace')
      assert(u.evidence.flow.origins.includes(patch+'#change'))
      assert(u.evidence.flow.origins.includes(caller+'#pass'))
      assert.deepEqual(u.evidence.flow.targets,[first])
      const q = await run('effects',{start:target,binding:first,kind:'read'})
      assert.equal(q.total,0)
      assert.equal(q.staticTruth,'unknown')
      assert.equal(factsSha,(await scan(true)).factsSha)
    }
    put({[patch]:'export function change(x){ x[key]=answer }'})
    assert.deepEqual((await scan()).staticUses,all.slice(2))
    put({[patch]:base[patch]})
    assert.deepEqual((await scan()).staticUses,all)
  }))

test('protocol changes apply only to the unshadowed constructor',()=>
  exercise({},async({put,scan})=>{
    for (const statement of ["Map.prototype.get=answer", "globalThis.Map.prototype['get']=answer",
      "Reflect.set(Map.prototype,'get',answer)","const proto=Map.prototype; proto.get=answer"]) {
      put({[patch]:base[patch]+'; '+statement})
      const {changed,staticUses,factsSha} = await scan()
      assert.deepEqual(staticUses,[all[1],all[3]],statement)
      assert.deepEqual(changed.map(u=>u.subject.receiverSymbol),[first,second])
      assert.equal(factsSha,(await scan(true)).factsSha)
    }
    for (const statement of ['class Map{}; Map.prototype.get=answer',
      'function shadow(globalThis){globalThis.Map.prototype.get=answer}', 'const obj={}; obj.get=answer']) {
      put({[patch]:base[patch]+'; '+statement})
      assert.deepEqual((await scan()).staticUses,all,statement)
    }
  }))

test('a third-file replacement invalidates an existing review without reviving it on restore',()=>
  exercise({
    [caller]:base[caller]+'\nexport function route(cb){cb()}',
    'invaria.bindings.json':{version:1,bindings:[{id:'path',from:caller+'#route',expression:'cb()',
      kind:'call',target,complete:true,rationale:'Reviewed route.',evidence:[caller+'#route']}]}
  },async({put,scan,run})=>{
    await scan()
    const {change:{imported:[id]}} = await run('bindings import')
    const status = async()=>(await run('uncertainty inspect',{id})).uncertainty.status
    assert.equal(await status(),'resolved')
    put({'src/external.ts':"import {first} from './data'; first.set=answer"})
    const after = await scan()
    assert.deepEqual(after.staticUses,all.filter(a=>a!==all[1]))
    assert.deepEqual(after.stale,[id])
    assert.equal(await status(),'stale')
    assert.equal(after.factsSha,(await scan(true)).factsSha)
    put({'src/external.ts':null})
    assert.deepEqual((await scan()).staticUses,all)
    assert.equal(await status(),'stale')
  }))
