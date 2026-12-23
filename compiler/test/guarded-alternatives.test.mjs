import test from 'node:test'
import assert from 'node:assert/strict'
import {normalize,sourceIndex} from '../core/facts.mjs'
import {bindBranches} from '../core/branches.mjs'
import {hash} from '../core/util.mjs'
import {branchReader} from '../core/review/branches.mjs'
import {admits,argumentsFor,branchIndex,branchProof} from '../model/branches.mjs'
import {effectKernel} from '../model/effects.mjs'

const file = 'src/control.demo', id = name=>file+'#'+name
const point = line=>({file,line,column:1,end:line})
const plugin = {id:'lang-demo',manifest:{kind:'language'}}
const source = sourceIndex({[file]:'enter()\nlookup()\nleft()\nright()\nlater()'})
const declarations = ['entry','select','left','right','later'].map((name,i)=>({
  ...point(i+1),name,id:id(name),kind:'function'
}))
const call = {...point(1),from:id('entry'),to:id('select')}
const actual = {...call,index:0,literal:hash('s:public')}
const guard = {...point(2),endColumn:9,from:id('select'),index:0,literal:hash('s:private'),when:true,target:id('left')}
const issue = {id:'unc_0000000000000000',layer:'language',enclosing:id('select'),kind:'dynamic-dispatch',
  subject:{kind:'call',effectBound:'may-call'},site:point(2),status:'pending',
  evidence:{candidates:['left','right'].map(name=>({symbolId:id(name)})),candidateSetClosed:false}}

function bind({guards=[guard],uncertainties=[issue],calls=[call]}={}) {
  const symbols = new Map(declarations.map(s=>[s.id,structuredClone(s)]))
  const ir = normalize(plugin,{symbols:[...symbols.values()],anchors:[],syntax:{scopes:{},actuals:[actual],guards}},
    source,symbols,'demo')
  const facts = {calls,uncertainties:structuredClone(uncertainties),exports:{}}
  bindBranches(facts,new Map([[file,{ir,plugin:plugin.id}]]),symbols)
  const branches = branchIndex(facts.branches)
  return {facts,branches,symbols,inputs:argumentsFor(branches,call)}
}

test('a rejected candidate does not close the question, narrow a sibling or authorize another target',()=>{
  const {facts,branches,symbols,inputs} = bind()
  const edges = (u,values)=>[...effectKernel.alternatives(facts,{symbols,branches},u,undefined,values)]
  const all = edges(issue)
  assert.deepEqual(all.map(e=>e.to),[id('left'),id('right')])
  assert.deepEqual(edges(issue,inputs).map(e=>e.to),[id('right')])
  assert(admits(branches,inputs,issue.enclosing,issue.site))
  assert(admits(branches,inputs,issue.enclosing,{...all[0],uncertaintyId:undefined}))
  assert(admits(branches,inputs,issue.enclosing,{...all[0],uncertaintyId:'other'}))
  assert(!admits(branches,inputs,issue.enclosing,all[0]))
  const known = new Map([[0,guard.literal]])
  const proof = values=>branchProof(branches,{id:issue.enclosing,values},all[0]).conditions
  assert.equal(proof()[0].known,false)
  assert.equal(proof(known)[0].known,true)
  assert.equal(proof(known)[0].target,id('left'))
  const partial = {...issue,status:'partial',resolution:{business:{id:'binding'},provenance:{actor:'human'},
    supplementalFacts:{calls:[{to:id('left')},{to:id('later')}]}}}
  assert.deepEqual(edges(partial,inputs).map(e=>e.to),[id('later'),id('right')])
  const ctx = {issue:structuredClone(issue),sources:declarations.map(s=>({symbol:s.id,file,start:s.line,end:s.line}))}
  branchReader(facts.branches)(ctx)
  const [row] = ctx.issue.branchEvidence.comparisons
  assert.equal(row.candidateTarget,id('left'))
  assert.equal(row.inputMatchesCondition,false)
  assert(!JSON.stringify(ctx.issue.branchEvidence).includes(guard.literal))
})

test('candidate conditions require one independently witnessed target, exact site and language source',()=>{
  const missing = {guards:[{...guard,target:id('later')}]}
  for (const args of [missing,{guards:[{...guard,column:2}]},{uncertainties:[issue,{...issue,id:'duplicate'}]},
    {calls:[call,{...point(2),from:guard.from,to:guard.target}]},{uncertainties:[{...issue,layer:'framework'}]},
    {uncertainties:[{...issue,subject:{kind:'call',effectBound:'may-escape'}}]}]) {
    assert.equal(bind(args).facts.branches,undefined)
  }
  assert.throws(()=>bind({guards:[{...guard,uncertaintyId:issue.id}]}),{code:'PLUGIN_CONTRACT'})
  const before = bind().facts.uncertainties[0]
  const after = bind({guards:[{...guard,target:id('right')}]}).facts.uncertainties[0]
  assert.notEqual(before.dependencyDigest,after.dependencyDigest)
})
