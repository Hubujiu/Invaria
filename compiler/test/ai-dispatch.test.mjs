import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {validateAnswer} from '../ai/analysts.mjs'
import {supplied} from '../core/overlay.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/box.go', target = file+'#Work'
const code = `package box
var Jobs = make(chan int)
var Handled, Created int
func Send(){ Jobs <- 3 }
func Work(){
   Created++
   for n:=range Jobs { Handled+=n }
}
`
const claims = {effect:'call',targets:[target],evidence:[file],complete:true,rationale:'Process this delivery.'}

test('a unanimous call to one window generates a previewable partial declaration only',()=>
  fixture({[file]:code},async(root,put)=>{
    const seen = []
    const analysts = Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,analyze(c){
      seen.push(c)
      return structuredClone(claims)
    }}]))
    const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root,analysts})
    await ask('sync')
    const {facts} = await ask('facts')
    const issue = facts.uncertainties.find(u=>u.evidence.dispatchWindows)
    assert.deepEqual(issue.evidence.dispatchWindows.map(w=>w.target),[target])
    const ids = [issue.id]
    const draft = await ask('bindings generate',{ids})
    assert.equal(draft.items[0].status,'partial')
    assert.equal(seen.length,2)
    assert.deepEqual(seen[0],seen[1])
    assert(!seen[0].truncated)
    const {reviewDigest,generationId,items} = await ask('bindings preview')
    assert.equal(items[0].status,'partial')
    await ask('bindings import',{reviewDigest,generationId})
    const writes = async(view='possible')=>(await ask('effects',{start:'Send',kind:'write',view})).items.map(i=>i.binding)
    assert.deepEqual(await writes(),[file+'#Handled'])
    assert.deepEqual(await writes('confirmed'),[])
    assert.deepEqual((await ask('facts')).facts,facts)
    put({[file]:code.replace('Handled+=n','Created+=n')})
    const edit = await ask('sync',{reanalyze:true})
    assert.deepEqual(edit.stale,ids)
    assert.deepEqual(edit.reanalysis.counts,{partial:1})
    assert.equal(seen.length,4)
    assert.deepEqual(await writes(),[file+'#Created'])
    assert.deepEqual(await writes('confirmed'),[])
  }))

test('a previously visible target cannot bypass a withdrawn delivery by reappearing as a source or hint',()=>{
  const symbol = {id:target,kind:'function'}
  const issue = {enclosing:file+'#Send',evidence:{dispatchInvalidated:[target],candidates:[]}}
  assert.throws(()=>validateAnswer(claims,{issue,symbols:[symbol],sources:[{file}]}),{code:'AI_INVALID_ANSWER'})
  assert.throws(()=>supplied({to:target},issue,new Map([[target,symbol]]),{}),{code:'INVALID_RESOLUTION'})
})
