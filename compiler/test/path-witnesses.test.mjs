import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file='src/work.js', id=name=>file+'#'+name
const code=`import {readdirSync,readFileSync,renameSync,rmSync} from 'node:fs'
import {join} from 'node:path'
const origin='tree', other='tree'
export function relocate(){
  readdirSync(origin)
  renameSync(origin,other)
  rmSync(origin)
}
export function ambiguous(){
  readdirSync(origin)
  readFileSync(origin)
  renameSync(origin,other)
}
export function leaf(){
  readdirSync(origin)
  renameSync(join(origin,'part'),other)
}
export function parameter(p){
  readdirSync(p)
  renameSync(p,other)
}
export function run(){parameter(origin)}`
const rationale='Review the entry being moved at this operand.'
const sample=(source,check)=>fixture({[file]:source},async(root,put)=>{
  const ask=(op,args={},actor='human')=>bus.dispatch(op,args,{root,actor})
  const sync=async(source,options={})=>{
    if (source) put({[file]:source})
    const change=await ask('sync',options)
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const writes=name=>facts.uncertainties.filter(u=>u.enclosing===id(name) && u.reason.code==='VALUE_WRITE')
      .sort((a,b)=>a.site.line-b.site.line || a.evidence.argumentSite.column-b.evidence.argumentSite.column)
    return {change,writes}
  }
  const decide=(u,binding,actor)=>ask('uncertainty resolve',{id:u.id,kind:'write',binding,rationale},actor)
  await check({...await sync(),sync,ask,decide})
})

test('evidence flows between move endpoints without confusing identical literals, children or competing uses',()=>
  sample(code,async({writes,ask,decide})=>{
    const [source,dest,remove]=writes('relocate')
    const dir=id('origin::directory'),other=id('other::directory')
    for(const [u,binding] of [[source,dir],[dest,other],[remove,dir]]) {
      const flow=u.evidence.flow
      assert.deepEqual(flow.targets,[binding])
      assert.equal(flow.pathUseCount,1)
      assert.equal(flow.pathUses[0].method,'readdirSync')
      assert.deepEqual(flow.paths,[{target:binding,relation:'self'}])
    }
    for (const [i,u] of writes('ambiguous').entries()) {
      const flow=u.evidence.flow
      const base=i?'other':'origin'
      assert.deepEqual(flow.targets,['directory','file'].map(kind=>id(base+'::'+kind)))
      assert.deepEqual(flow.pathUses.map(s=>s.object),['directory','file'])
      assert(flow.unboundInputs)
      assert.equal(flow.resourceKind,undefined)
      for (const binding of flow.targets)
        await assert.rejects(decide(u,binding),{code:'INVALID_RESOLUTION'})
    }
    const [child,to]=writes('leaf')
    assert.deepEqual(child.evidence.flow.paths,[{target:dir,relation:'child'}])
    assert(!child.evidence.flow.pathUses)
    assert(!to.evidence.flow.pathUses)
    const items=(await ask('effects',{start:id('run'),view:'possible',kind:'write'})).items
    assert.deepEqual(items.map(i=>i.binding).sort(),[dir,other].sort())
    assert(items.every(i=>i.staticTruth==='unknown'))
  }))

test('moving a witness is stable, replacing its type expires both approvals permanently',()=>
  sample(code,async({writes,ask,decide,sync,change})=>{
    const [a,b]=writes('relocate')
    for (const u of [a,b]) await decide(u,u.evidence.flow.targets[0])
    const confirmed=async()=> (await ask('effects',{start:id('relocate'),kind:'write'})).items
    assert.equal((await confirmed()).length,2)
    assert.deepEqual((await sync(code.replace('  readdirSync','  // look up entries\n  readdirSync'))).change.stale,[])
    assert.equal((await confirmed()).length,2)
    const edit=await sync(code.replace('  readdirSync','  readFileSync'))
    assert.deepEqual(edit.change.stale.sort(),[a.id,b.id].sort())
    assert(edit.writes('relocate').every(u=>u.evidence.flow.resourceKind==='file'))
    assert.deepEqual(await confirmed(),[])
    assert.equal((await sync(code)).change.factsSha,change.factsSha)
    assert.equal((await sync(null,{full:true})).change.factsSha,change.factsSha)
    assert.deepEqual(await confirmed(),[])
  }))

test('a conflicting witness beyond the preview still blocks closure and marks the review context incomplete',()=>
  sample(code.replace('  readdirSync(origin)','  readdirSync(origin)\n'.repeat(20)+'  readFileSync(origin)'),
    async({writes,ask,decide})=>{
      const [source]=writes('relocate')
      const flow=source.evidence.flow
      assert.equal(flow.pathUses.length,16)
      assert.equal(flow.pathUseCount,21)
      assert(flow.pathUses.every(s=>s.object==='directory'))
      assert(flow.unboundInputs)
      const {items:[{context}]}=await ask('bindings context',{ids:[source.id]})
      assert(context.truncated)
      assert.deepEqual(context.issue.evidence.flow.pathUses,flow.pathUses)
      await assert.rejects(decide(source,id('origin::directory')),{code:'INVALID_RESOLUTION'})
    }))
