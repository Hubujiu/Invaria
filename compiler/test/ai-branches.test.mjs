import assert from 'node:assert/strict'
import test from 'node:test'
import {branchReader} from '../ai/branches.mjs'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/demo.py'
const id = name=>file+'#'+name
const source = `rows={}
def save(): rows[1]=42
def route(cb, tag):
    if tag == "yes": cb()
def selected(): route(save, "yes")
def ignored(): route(save, "no")
def forward(cb, v): route(cb, v)
`

test('independent readers receive the same bounded call comparisons, including an unresolved forwarding step',()=>
  fixture({[file]:source},async(root,put)=>{
    const log = []
    const analysts = Object.fromEntries(['proposer','reviewer'].map(role=>[role,{id:role,analyze(context) {
      log.push(structuredClone(context))
      // Mutating a reader's copy cannot affect its peer or any saved input.
      context.issue.branchEvidence.comparisons.length = 0
      return {effect:'call',targets:[id('save')],evidence:[id('route')],complete:true,rationale:'A conditional callback.'}
    }}]))
    const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root,analysts})
    await ask('sync')
    const facts = (await ask('facts')).facts
    const u = facts.uncertainties.find(i=>i.enclosing===id('route') && i.evidence.flow)
    const ids = [u.id]
    const {context} = (await ask('bindings context',{ids})).items[0]
    const {branchEvidence:proof} = context.issue
    assert.equal(context.truncated,false)
    assert.equal(proof.exhaustive,false)
    const calls = c=>c.issue.branchEvidence.comparisons.map(row=>[row.call.from,row.inputMatchesCondition])
    assert.deepEqual(calls(context),[[id('selected'),true],[id('ignored'),false],[id('forward'),null]])
    assert.equal(proof.comparisons[2].forwardedParameterIndex,1)
    assert(proof.comparisons.every(c=>c.parameterIndex===1 && c.link==='static' &&
      c.controlledRegion.from===id('route') && c.controlledRegion.line===4 && c.test==='equal'))
    assert(!/[0-9a-f]{64}/.test(JSON.stringify(proof)))
    const drafts = await ask('bindings generate',{ids})
    assert.deepEqual(log,[context,context])
    assert.equal(drafts.items[0].status,'partial')
    const {reviewDigest,generationId} = await ask('bindings preview')
    await ask('bindings import',{reviewDigest,generationId})
    const report = (start,view='possible')=>ask('effects',{start,kind:'write',view})
    assert.deepEqual((await report('selected')).items.map(e=>e.binding),[id('rows')])
    assert.equal((await report('ignored')).total,0)
    // Passing a function value still leaves an independent escape question.
    // Neither that escape nor a partial decision proves a call.
    for (const start of ['selected','ignored']) {
      assert.equal((await report(start,'confirmed')).truth,'unknown')
      assert.equal((await report(start,'confirmed')).total,0)
      assert((await report(start,'frontiers')).items.some(i=>i.kind==='callback-escape'))
    }
    assert.deepEqual((await ask('facts')).facts,facts)
    put({[file]:source.replace('"no"','"yes"')})
    const edit = await ask('sync',{reanalyze:true})
    assert.deepEqual(edit.stale,ids)
    assert.deepEqual(edit.reanalysis.counts,{partial:1})
    assert.equal(log.length,4)
    assert.deepEqual(log[2],log[3])
    assert.equal(calls(log[2])[1][1],true)
    assert(!log[2].issue.resolution)
    for (const start of ['selected','ignored']) {
      assert.equal((await report(start)).truth,'unknown')
      assert.deepEqual((await report(start)).items.map(e=>e.binding),[id('rows')])
    }
    assert.deepEqual((await ask('coverage')).bindings,{stale:1})
    assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
  }))

test('candidate selector evidence is site specific, omits unavailable sources and never reveals selector keys',()=>{
  const location = {file,line:1,column:1,end:1,index:'message:'+'a'.repeat(64)}
  const guard = {...location,from:id('dispatch'),endColumn:5,when:false,literal:'b'.repeat(64)}
  const input = {...location,from:id('emit'),to:guard.from,literal:guard.literal,uncertaintyId:'one'}
  const context = ()=>({sources:[guard.from,input.from].map(symbol=>({file,start:1,end:1,symbol})),
    issue:{id:'one',site:location,enclosing:input.from},truncated:false})
  const add = branchReader({guards:[guard],actuals:[input,{...input,uncertaintyId:'two',literal:'c'.repeat(64)}]})
  const visible = context()
  add(visible)
  const proof = visible.issue.branchEvidence
  assert.equal(proof.comparisons.length,1)
  const [row] = proof.comparisons
  assert.equal(row.selector,'message')
  assert.equal(row.link,'candidate')
  assert.equal(row.test,'not-equal')
  assert.equal(row.inputMatchesCondition,false)
  assert(!/[0-9a-f]{64}/.test(JSON.stringify(proof)))
  const hidden = context()
  hidden.sources.shift()
  add(hidden)
  assert(!hidden.issue.branchEvidence && hidden.truncated)
  const full = context()
  full.sources[0].text = 'a'.repeat(128*1024-Buffer.byteLength(JSON.stringify(full))-128)
  add(full)
  assert(!full.issue.branchEvidence && full.truncated)
  assert(Buffer.byteLength(JSON.stringify(full))<=128*1024)
  const large = context()
  branchReader({guards:Array.from({length:20},(_,i)=>({...guard,endColumn:i+3})),actuals:[input]})(large)
  assert.equal(large.truncated,true)
  assert.equal(large.issue.branchEvidence.comparisons.length,12)
})
