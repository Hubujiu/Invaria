import test from 'node:test'
import assert from 'node:assert/strict'
import {emptyFacts} from '../core/facts.mjs'
import {checkApproval,checkCompletion} from '../core/approval.mjs'
import {effects} from '../model/navigation.mjs'

const file='src/example.txt', id=name=>file+'#'+name, site=line=>({file,line,column:1,end:line})
const start=id('start'), to=id('write'), binding=id('value')
const symbols=['start','write','value'].map((name,i)=>({
  ...site(i+1),id:id(name),name,kind:i<2?'function':'state'
}))
const declaration={...site(2),symbolId:to,name:'write'}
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
