import test from 'node:test'
import assert from 'node:assert/strict'
import {emptyFacts} from '../core/facts.mjs'
import {checkApproval,checkCompletion} from '../core/approval.mjs'
import {driftReason,makeDecision} from '../core/overlay.mjs'
import {effects} from '../model/navigation.mjs'

const file='src/example.txt', id=name=>file+'#'+name, site=line=>({file,line,column:1,end:line})
const start=id('start'), to=id('write'), binding=id('value')
const symbols=['start','write','value'].map((name,i)=>({
  ...site(i+1),id:id(name),name,kind:i<2?'function':'state'
}))
const declaration={...site(2),symbolId:to,name:'write'}
const other=id('other')
const index=new Map([...symbols,{id:binding,kind:'resource'},{id:other,kind:'resource'}].map(s=>[s.id,s]))
const access=(kind,target=binding)=>({from:start,binding:target,kind})
const human={actor:'human',facts:emptyFacts('demo')}
const invalid={code:'INVALID_RESOLUTION'}

test('a single human observation can narrow an open resource bound, never a witnessed write',()=>{
  const {uncertainties:[base]}=projection({candidates:[{...site(3),symbolId:binding,name:'value'}]})
  const u={...base,layer:'framework',kind:'framework-lifecycle',codeDigest:'a'.repeat(64),
    subject:{kind:'resource',targetSymbol:binding,effectBound:'may-write'}}
  const extra={accesses:[access('read')]}
  const confirm=(issue,review,edges=extra)=>checkCompletion(issue,'resolved',edges,index,review)
  confirm(u,human)
  const original=makeDecision(u,index,extra,{actor:'human',status:'resolved',rationale:'Inspected this site.'})
  assert.equal(driftReason(original,u,index,null,human.facts),undefined)
  assert.throws(()=>checkApproval(u,'resolved',null,null,extra,'ai'),{code:'HUMAN_REQUIRED'})
  for (const mode of [undefined,{...human,actor:'ai'},{...human,business:{id:'general'}}])
    assert.throws(()=>confirm(u,mode),invalid)
  for (const edges of [[access('read',other)],[access('read'),access('write',other)]])
    assert.throws(()=>confirm(u,human,{accesses:edges}),invalid)
  for (const patch of [{layer:'linker'},{storageUses:[{from:start,storage:null,incomplete:true}]},
    {storageUses:[{from:start,storage:other}]},{localReview:{missing:1}}])
    assert.throws(()=>confirm({...u,...patch},human),invalid)
  for (const patch of [{candidateSetClosed:true},{flow:{role:'receiver',targets:[binding]}},
    {inputGaps:[{}]},{candidates:[...u.evidence.candidates,declaration]}])
    assert.throws(()=>confirm({...u,evidence:{...u.evidence,...patch}},human),invalid)
  for (const collection of ['operations','accesses']) {
    const facts={...human.facts,[collection]:[{...u.site,...access('write')}]}
    assert.throws(()=>confirm(u,{...human,facts}),invalid)
    assert.equal(driftReason(original,u,index,null,facts),'evidence-changed')
  }
})

test('a direct method observation covers the real receivers and no other effects',()=>{
  for (const kind of ['read','write']) {
    const flow={role:'receiver',targets:[binding],effects:[{kind,target:binding,method:'perform'}]}
    const {uncertainties:[u]}=projection({flow})
    const confirm=(accesses,calls=[],review=human)=>checkCompletion(u,'resolved',{accesses,calls},index,review)
    const right=access(kind)
    confirm([right])
    assert.throws(()=>confirm([right],[],{...human,business:{}}),invalid)
    assert.throws(()=>confirm([right],[],{...human,actor:'ai'}),invalid)
    assert.throws(()=>confirm([access(kind==='write'?'read':'write')]),invalid)
    assert.throws(()=>confirm([access(kind,other)]),invalid)
    assert.throws(()=>confirm([right,access(kind,other)]),invalid)
    assert.throws(()=>confirm([right],[{from:start,to}]),invalid)
    flow.targets.push(other)
    assert.throws(()=>confirm([right]),invalid)
    flow.effects.push({kind,target:other,method:'perform'})
    assert.throws(()=>confirm([right]),invalid)
    confirm([right,access(kind,other)])
  }
})
function projection(evidence,partial) {
  const u={site:site(1),id:'unc_0000000000000000',kind:'dynamic-dispatch',enclosing:start,
    status:'pending',subject:{kind:'call',effectBound:'may-call',targetFile:file},
    reason:{summary:'Unresolved dispatch',code:'UNRESOLVED'},
    evidence:{candidateSetClosed:false,candidates:[],...evidence}}
  if (partial) {
    const extra={calls:[{from:start,to}]}
    checkCompletion(u,'partial',extra,new Map(symbols.map(s=>[s.id,s])))
    u.status='partial'
    u.resolution={business:{id:'manual'},provenance:{actor:'human'},supplementalFacts:extra}
  }
  return {...emptyFacts('demo'),symbols,files:[{file}],topology:{modules:[]},entities:[],diagnostics:[],
    uncertainties:[u],accesses:[{...site(2),kind:'write',from:to,binding,provenance:'static'}]}
}

for (const [label,evidence] of [
  ['definition hint',{symbolHints:[{provider:'index',symbolId:to}]}],
  ['neighbor of a missing export',{missingLinkKey:'source:'+file+'#absent',candidates:[declaration]}],
  ['explicit operation candidate',{candidates:[declaration]}]
]) test(label+' preserves the distinction between review, possible and confirmed paths',()=>{
  for (const partial of [false,true]) {
    const view=projection(evidence,partial)
    const query=mode=>effects(view,{start,kind:'write',view:mode})
    const possible=query('possible')
    assert.deepEqual(query('frontiers').items[0].candidates,[to])
    assert.equal(possible.truth,'unknown')
    assert.deepEqual(query('confirmed').items,[])
    const witnessed=label==='explicit operation candidate'
    const supported=partial || witnessed
    assert.deepEqual(possible.items.map(e=>e.binding),supported?[binding]:[])
    if (supported) assert.equal(possible.items[0].path[0].provenance,'candidate')
    const [issue]=view.uncertainties, extra={calls:[{from:start,to}]}
    for (const status of ['resolved','dismissed']) {
      const check=actor=>checkApproval(issue,status,null,null,status==='resolved'?extra:{},actor)
      check('human')
      if (!witnessed) assert.throws(()=>check('ai'),{code:'HUMAN_REQUIRED'})
    }
  }
})
