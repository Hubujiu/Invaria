import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'
import {validateAnswer} from '../ai/analysts.mjs'
import {accountsForOperation} from '../core/approval.mjs'

const file='src/streams.js', id=name=>file+'#'+name
const code=`const ledger = new Map()
  class Channel {
    *pages(){ledger.set(1,true); yield true}
    create(){return this.pages()}
    drain(){for(const x of this.pages()){} }
  }
  async function* other(){ledger.set(2,true); yield false}`
const scenario = run=>()=>fixture({[file]:code,'src/lib.py':'async def later(): pass'},async(root,put)=>{
  const ask=(name,args={},actor='human')=>bus.dispatch(name,args,{root,actor})
  await ask('sync')
  const {facts}=await ask('facts')
  const create=facts.uncertainties.find(u=>u.enclosing===id('create@1'))
  const drain=facts.uncertainties.find(u=>u.enclosing===id('drain@1') && u.evidence.flow?.consumption)
  const body=facts.deferredResults.find(e=>e.from===id('pages@1')).to
  const other=facts.deferredResults.find(e=>e.from===id('other')).to
  const later='src/lib.py#later'
  const symbols=new Map(facts.symbols.map(s=>[s.id,s]))
  assert.deepEqual([body,other,later].map(key=>symbols.get(key).execution),['sync','async','await'])
  await run({ask,put,symbols,create,drain,body,other,later})
})

test('a deferred body is not an ordinary resolution target, even for a human or a partial declaration',
  scenario(async({ask,put,symbols,create,drain,body,other,later})=>{
    const rationale='Check the actual execution phase of this declaration.'
    for (const [issue,targets] of [[create,[body,other,later]],[drain,[other,later]]]) {
      for (const to of targets) {
        const extra={calls:[{from:issue.enclosing,to}]}
        for (const status of ['resolved','partial'])
          assert(!accountsForOperation(issue,status,extra,symbols))
        for (const actor of ['human','ai'])
          await assert.rejects(ask('uncertainty resolve',{id:issue.id,to,rationale},actor),{code:'INVALID_RESOLUTION'})
        const answer={effect:'call',targets:[to],complete:false,evidence:[file],rationale}
        assert.throws(()=>validateAnswer(answer,{issue,symbols:[...symbols.values()],sources:[{file}]}),
          {code:'AI_INVALID_ANSWER'})
      }
    }
    for (const complete of [true,false]) {
      put({'invaria.bindings.json':{version:1,bindings:[{id:'bad',from:create.enclosing,target:body,
        expression:create.reason.expression,kind:'call',complete,evidence:[file],rationale}]}})
      await assert.rejects(ask('bindings preview'),{code:'INVALID_RESOLUTION'})
    }
    assert.equal((await ask('effects',{start:'create',view:'confirmed'})).total,0)
    assert.equal((await ask('effects',{start:'create',view:'deferred'})).total,1)
  }))

test('a matching consumer can be reviewed independently from its producer and expires after a phase change',
  scenario(async({ask,put,create,drain,body})=>{
    const rationale='Verify the matching mode in this isolated fixture.'
    const decision={id:drain.id,to:body,rationale}
    await assert.rejects(ask('uncertainty resolve',decision,'ai'),{code:'HUMAN_REQUIRED'})
    await ask('uncertainty resolve',decision)
    await ask('uncertainty resolve',{id:create.id,to:id('pages@1'),rationale})
    const effects=(start,view='confirmed')=>ask('effects',{start,view,kind:'write'})
    assert.equal((await effects('create')).total,0)
    assert.equal((await effects('drain')).total,1)
    const [conditional]=(await effects('create','deferred')).items
    assert.deepEqual(conditional.assumptions,[create.id])
    assert.equal(conditional.truth,'unknown')
    put({[file]:code.replace('*pages()', 'async *pages()')})
    const edit=await ask('sync')
    assert(edit.stale.includes(drain.id) || edit.archived.includes(drain.id))
    assert.equal((await effects('drain')).total,0)
    assert.equal((await effects('drain','possible')).total,0)
    assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
  }))
