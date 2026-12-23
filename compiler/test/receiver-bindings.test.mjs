import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {businessContext,selectedBindings} from '../core/business.mjs'
import {makeDecision,targets as symbolIndex} from '../core/overlay.mjs'
import {transaction} from '../core/store.mjs'
import {fixture} from './helpers.mjs'

const from='src/logic.demo#use', targets=['src/logic.demo#left','src/logic.demo#right']
const subject={kind:'call',effectBound:'may-call'}
const parameter={owner:from,index:0}
const rule={id:'request',uncertaintyId:'unc_0123456789abcdef',from,targets,evidence:targets,complete:true,rationale:'Reviewed both concrete inputs.'}

function select(kind,flow,operation=subject,other={}) {
  const context=businessContext(JSON.stringify({version:1,bindings:[{...rule,kind}]}))
  const u={id:'unc_0123456789abcdef',enclosing:from,subject:operation,evidence:{flow,...other}}
  const facts={variant:'default',calls:[],references:[],uncertainties:[u]}
  return [...selectedBindings(context,[{variant:facts.variant,facts}])]
}

test('a complete method binding requires exactly one matching effect for every proven parameter target',()=>{
  for(const kind of ['read','write']) {
    const opposite=kind==='read'?'write':'read'
    const effects=targets.map(target=>({kind,target,method:'perform'}))
    const flow={role:'receiver',parameter,targets,effects}
    assert.equal(select(kind,flow).length,1)
    const failed=run=>assert.throws(run,{code:'INVALID_BINDINGS'})
    failed(()=>select(opposite,flow))
    failed(()=>select(kind,flow,{...subject,effectBound:'unknown-effect'}))
    failed(()=>select(kind,flow,subject,{inputGaps:[{}]}))
    for(const patch of [
      {role:'invoke'},{parameter:undefined},{unboundInputs:true},{inputGaps:[{}]},
      {truncated:true},{truncated:true,previewOnly:true},{targets:[],effects:[]},
      {effects:undefined},{effects:[effects[0]]},{effects:[effects[0],effects[0]]},
      {effects:[effects[0],{...effects[1],kind:opposite}]},
      {effects:[...effects,{...effects[1],kind:opposite}]}
    ]) failed(()=>select(kind,{...flow,...patch}))
  }
})

test('one observed read stays reviewable even with a single target and an old AI approval',()=>fixture({
  'src/query.ts':`export const table = new Map()
export function lookup(store=table){store.get('key')}
export function start(){lookup()}`
},async(root,put)=>{
  const ask=(cmd,args={},actor='human')=>bus.dispatch(cmd,args,{root,actor})
  const start=await ask('sync')
  const {facts}=await ask('facts')
  const from='src/query.ts#lookup',target='src/query.ts#table'
  const u=facts.uncertainties.find(row=>row.enclosing===from&&row.evidence.flow)
  const {id}=u, kind='read', rationale='Verified the default receiver of the lookup.'
  assert.deepEqual(u.evidence.flow.effects,[{kind,target,method:'get'}])
  const human={code:'HUMAN_REQUIRED'}
  const query=async()=>(await ask('effects',{start:'src/query.ts#start',kind,view:'confirmed'})).items
  const request={id,kind,binding:target,rationale}
  await assert.rejects(ask('uncertainty resolve',request,'ai'),human)
  await assert.rejects(ask('uncertainty dismiss',{id,rationale},'ai'),human)
  const putBinding=complete=>put({'invaria.bindings.json':{version:1,bindings:[
    {id:'read',from,uncertaintyId:id,kind,target,evidence:[target],complete,rationale}
  ]}})
  putBinding(false)
  assert.equal((await ask('bindings import',{},'ai')).change.partial,1)
  assert.deepEqual(await query(),[])
  await ask('undo')
  putBinding(true)
  const {generationId,reviewDigest,items}=await ask('bindings preview',{},'ai')
  assert.equal(items[0].humanRequired,true)
  await assert.rejects(ask('bindings import',{generationId,reviewDigest},'ai'),human)
  await ask('bindings import',{generationId,reviewDigest})
  assert.deepEqual((await query()).map(i=>i.binding),[target])
  await ask('undo')
  const old=makeDecision(u,symbolIndex(facts),{accesses:[{from,kind,binding:target}]},
    {status:'resolved',rationale,actor:'ai'})
  put({'old.json':{schema:3,resolutions:[old]}})
  await assert.rejects(ask('resolutions import',{file:'old.json'}),human)
  await transaction(root,'write',({write})=>write.resolution(old))
  const changed=await ask('sync')
  assert.equal(changed.factsSha,start.factsSha)
  assert.deepEqual(changed.stale,[id])
  const current=(await ask('model')).model.uncertainties.find(row=>row.id===id)
  assert.equal(current.resolution.staleReason,'review-required')
  assert.deepEqual(await query(),[])
  await ask('uncertainty resolve',request)
  assert.deepEqual((await query()).map(i=>i.binding),[target])
}))
