import test from 'node:test'
import assert from 'node:assert/strict'
import {normalize,sourceIndex,emptyFacts,validateFacts,evidenceDigest} from '../core/facts.mjs'
import {needsHuman,checkCompletion} from '../core/approval.mjs'
import {effects} from '../model/navigation.mjs'
import {predictions} from './generalization/predict.mjs'

const file = 'x.test'
const id = name=>file+'#'+name
const site = (line,column=1)=>({file,line,column,end:line})
const block = (column,endColumn)=>({...site(2,column),endColumn})
const symbols = ['start','receive','apply','left','right','closed'].map((name,i)=>
  ({...site(i+1),name,id:id(name),kind:i<3 ? 'function':'state'}))
const index = sourceIndex({[file]:'emit emit\n🟠 a b c d e\nupdate\nvar\nvar\nvar'})
const plugin = {id:'lang-test',manifest:{kind:'language'}}
const source = new Map(symbols.map(s=>[s.id,s]))
const window = (...ranges)=>({target:id('receive'),ranges})
function raw(windows,column=1) {
  return {site:site(1,column),enclosing:id('start'),kind:'dynamic-dispatch',
    subject:{kind:'call',effectBound:'may-call'},reason:{summary:'conditional delivery',code:'SEND'},
    evidence:{candidateSetClosed:false,candidates:[{...site(2),symbolId:id('receive'),name:'receive'}],dispatchWindows:windows}}
}
function sample(...inputs) {
  const data = normalize(plugin,{symbols,anchors:[],uncertainties:inputs},index,source,'demo')
  data.uncertainties.forEach((u,i)=>u.id='unc_'+String(i).padStart(16,'0'))
  const from = id('receive')
  const facts = {...emptyFacts('demo'),...data,files:[{file}],
    calls:[{...site(2,4),from,to:id('apply'),provenance:'static'}],
    accesses:[['apply',3,1,'left'],['receive',2,6,'closed'],['receive',2,8,'right']].map(([fn,line,col,to])=>
      ({...site(line,col),from:id(fn),kind:'write',binding:id(to),provenance:'static'}))}
  validateFacts(facts)
  return {...facts,topology:{modules:[]},entities:[],diagnostics:[]}
}
const paths = p=>effects(p,{start:id('start'),view:'possible',kind:'write'})
test('dispatch windows use half-open UTF-16 spans on the receiver only and do not merge unrelated contexts',()=>{
  const p = sample(raw([window(block(4,6))]),raw([window(block(8,9))],6))
  const query = paths(p)
  assert.equal(query.truth,'unknown')
  assert.equal(query.counts.confirmed,0)
  assert.equal(query.complete,false)
  assert.deepEqual(query.items.map(i=>i.binding).sort(),[id('left'),id('right')])
  assert.deepEqual(query.items.find(i=>i.binding===id('left')).path[0].dispatchRanges,[block(4,6)])
  assert.equal(query.items.find(i=>i.binding===id('left')).path.length,3)
  assert.equal(effects(p,{start:id('receive')}).total,3)
  const rows = predictions(p,[{...site(1),endColumn:5}],'',p,{})
  assert.deepEqual(rows[0].possibleIndirectWrites,[[file,4,1,'left']])
})
test('a window constrains local uncertainties and partial calls without certifying a whole callback',()=>{
  const p = sample(raw([window(block(8,9))]))
  const [u] = p.uncertainties
  const extra = {calls:[{from:id('start'),to:id('receive')}]}
  assert.equal(needsHuman(u,'resolved',null,null,extra),true)
  assert.throws(()=>checkCompletion(u,'resolved',extra,source),{code:'INVALID_RESOLUTION'})
  u.status='partial'
  u.resolution = {business:{id:'dispatch'},provenance:{actor:'human'},supplementalFacts:extra}
  const alt = {...u,site:site(2,6),enclosing:id('receive'),status:'pending',id:'unc_2222222222222222',
    evidence:{candidateSetClosed:false,candidates:[{...site(3),symbolId:id('apply')}]}}
  p.uncertainties.push(alt)
  assert.deepEqual(paths(p).items.map(i=>i.binding),[id('right')])
  const hash = e=>evidenceDigest(e,{},source,true)
  const v = sample(raw([window(block(6,9))])).uncertainties[0]
  assert.notEqual(hash(u),hash(v))
  assert.deepEqual(paths({...p,uncertainties:[v,alt]}).items.map(i=>i.binding).sort(),[id('closed'),id('left'),id('right')])
})
test('windows reject unknown, duplicate or closed targets, overlaps and ranges outside the captured declaration',()=>{
  const a = block(4,6), b = block(8,9)
  const closed = raw([window(a)])
  closed.evidence.candidateSetClosed = true
  const invalid = [[],[window()],[window(a),window(b)],[window(a,a)],[window(b,a)],[window(block(4,4))],
    [window(block(2,24))],[window({...a,end:3,endColumn:1})],[window({...a,file:'absent'})],
    [{target:id('apply'),ranges:[{...site(3),endColumn:2}]}],[window(...Array(17).fill(a))]]
  for (const u of [closed,...invalid.map(w=>raw(w))]) assert.throws(()=>sample(u),{code:'PLUGIN_CONTRACT'})
})
