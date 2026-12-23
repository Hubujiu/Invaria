import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {hash} from '../core/util.mjs'
import {parse} from '../plugins/builtin/languages/ecmascript/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool = new WorkerPool()
test.after(()=>pool.close())
const file='src/main.ts', library='src/channel.ts', patch='src/patch.ts'
const actions=`const red=new Set(), blue=new Set()
  function save(){red.add(1)}
  function report(){blue.add(1)}
`
const signatures='deliver(cb:()=>void):void; deliver(cb:()=>number):void;'
const body='deliver(cb:()=>unknown){cb()}', group=signatures+'\n'+body
const calls='first(){this.deliver(save)} second(){this.deliver(report)}'
const local=(methods=group,users=calls)=>actions+'export class Channel{'+methods+' '+users+'}'
const first=file+'#first@1', method=file+'#deliver@1'
const entry=facts=>facts.uncertainties.find(u=>u.enclosing===first && u.reason.expression?.includes('deliver(save)'))
const callback=facts=>facts.uncertainties.find(u=>u.reason.expression==='cb()')
function ir(code) {
  const unit=parse({files:{[file]:code},paths:[file],options:{},virtualStubs:{}}).byFile[file]
  assert.deepEqual(unit.parseErrors,[],code)
  return unit
}
function check(files,body) {
  return fixture(files,async(root,put)=>{
    const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root}))
    const sync=async(changes={})=>{
      put(changes)
      const result=await ask('sync')
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      assert.equal(result.factsSha,(await ask('sync',{full:true})).factsSha)
      return {...result,facts}
    }
    const effects=(start,view='possible')=>ask('effects',{start,view,kind:'write'})
    await body({ask,sync,effects,...await sync()})
  })
}

test('one implementation supplies an open dispatch and separate callback arguments for each instance call',async()=>{
  const owner='class Owner{#out=new Channel();'+calls.replaceAll('this.','this.#out.')+'}'
  for (const files of [
    {[file]:local(body)}, {[file]:local()}, {[file]:local().replaceAll('deliver','#deliver')},
    {[file]:local(group,'')+owner},
    {[file]:actions+"import {Channel} from './channel'; "+owner,[library]:'export class Channel{'+group+'}'},
    {[file]:actions+"import {Channel as Base} from './channel'; class Channel extends Base{} "+owner,
      [library]:'export class Channel{'+group+'}'}
  ]) await check(files,async({facts,effects})=>{
    const target=callback(facts).enclosing
    assert.equal(target,(files[library]?library:file)+(files[file].includes('#deliver')?'#private:deliver@1':'#deliver@1'))
    const call=entry(facts)
    assert.deepEqual(call.evidence.flow.targets,[target])
    assert.equal(call.evidence.candidateSetClosed,false)
    assert.equal(call.evidence.flow.open,true)
    assert(!facts.calls.some(c=>c.to===target))
    const input=callback(facts).evidence.flow
    assert.deepEqual(input.parameter,{owner:target,index:0})
    assert.equal(input.steps.filter(s=>s.kind==='argument' && s.conditional).length,2)
    for (const [start,binding] of [[first,'red'],[file+'#second@1','blue']]) {
      const result=await effects(start)
      assert.equal(result.staticTruth,'unknown')
      assert.deepEqual(result.items.map(i=>i.binding),[file+'#'+binding])
      assert.equal((await effects(start,'confirmed')).total,0)
    }
  })
})

test('only an invocation on the lexical instance supplies matching call evidence',async()=>{
  for (const code of [local(),local(body),local(group,calls.replaceAll('.deliver','["deliver"]')),
    local(group,calls.replace('this.deliver(save)','(()=>this.deliver(save))()')),
    local(group.replaceAll('deliver','other')+' deliver(cb){cb()}')]) {
    const unit=ir(code), rows=unit.syntax.flow
    assert.equal(unit.symbols.filter(s=>s.name==='deliver').length,1)
    const input=rows.find(r=>r.kind==='argument' && r.value.symbol===file+'#save')
    assert.equal(input.to,method)
    assert(input.expressionHash)
    assert.equal(input.expressionHash,rows.find(r=>r.kind==='invoke' && r.line===input.line && r.column===input.column).expressionHash)
  }
  const detached=local(group,calls.replace('this.deliver(save)','const f=this.deliver; f(save)'))
  await check({[file]:detached},async({facts,effects})=>{
    assert.equal(callback(facts).evidence.flow.parameter,undefined)
    assert.deepEqual((await effects(first)).items.map(i=>i.binding).sort(),[file+'#blue',file+'#red'])
  })
})

test('disconnected, invalid, decorated, replaced and shadowed declarations cannot supply the instance method',()=>{
  for (const code of [
    ...[signatures,group+body,signatures+' gap(){} '+body,signatures+' x=1; '+body,
      'deliver(n:number):void; '+body,'static deliver(cb:()=>void):void; '+body,
      'static '+group.replaceAll(';','; static '),'abstract '+group,'private '+signatures+body,
      'get deliver(){return save}',group+' get deliver(){return save}',group+' ["deliver"](){}',
      'deliver=save; '+group,group+' [unknown](){}',group+' edit(){this.deliver=other}',
      signatures+' @wrap '+body,'@wrap '+group,group.replace(body,'deliver(@wrap cb:()=>unknown){cb()}')
    ].map(source=>local(source)),
    local().replace('export class','@wrap export class'),local()+ 'Channel.prototype.deliver=outer',
    local(body)+'const p=Channel.prototype; p.deliver=outer',
    local()+'Object.defineProperty(Channel.prototype,"deliver",{value:outer})',
    local(group,'first(this:Other){this.deliver(save)}'),
    local(group,'first(){ function nested(){this.deliver(save)} nested() }')
  ]) {
    const rows=ir(code).syntax.flow ?? []
    assert(!rows.some(r=>r.kind==='argument' && r.value.symbol===file+'#save' && r.to===method),code)
    // A getter can have a separate invocation on the property read.
    assert(!rows.some(r=>r.kind==='invoke' && r.from===first && r.value.symbol===method &&
      r.expressionHash===hash('this.deliver(save)')),code)
  }
})

test('the reviewed implementation includes its overload signatures and keeps unrelated local edits isolated',()=>
  check({[file]:local(group+' unrelated(){return 1}')},async({facts,factsSha,sync,ask})=>{
    const source=local(group+' unrelated(){return 1}')
    const site=entry(facts).id, task=callback(facts).id, rationale='Check the selected method and the callback input.'
    for (const edit of [
      {[file]:source.replace('()=>number','()=>boolean')},
      {[file]:source.replace('cb()}','cb(); return 1}')},
      {[file]:source.replace('()=>number','number')},
      {[patch]:"import {Channel} from './main'; Channel.prototype.deliver=other"}
    ]) {
      await ask('uncertainty resolve',{id:site,to:method,rationale})
      await ask('uncertainty dismiss',{id:task,rationale})
      assert.deepEqual((await sync({[file]:source.replace('()=>number','/* doc */()=>number')})).stale,[])
      assert.deepEqual((await sync({[file]:source.replace('return 1','return 2')})).stale,[])
      const changed=await sync(edit)
      for (const id of [site,task]) assert(changed.stale.includes(id))
      if (edit[patch]) assert(!entry(changed.facts).evidence.flow.targets.includes(method))
      assert.equal((await sync({[file]:source,...(edit[patch]?{[patch]:null}:{})})).factsSha,factsSha)
      const {projection}=await ask('projection')
      for (const id of [site,task]) assert.equal(projection.uncertainties.find(u=>u.id===id).status,'stale')
    }
  }))
