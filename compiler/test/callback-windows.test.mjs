import test from 'node:test'
import assert from 'node:assert/strict'
import {emptyFacts,normalize,sealFacts,sourceIndex} from '../core/facts.mjs'
import {needsHuman,checkCompletion} from '../core/approval.mjs'
import {hash} from '../core/util.mjs'

const file='src/case.lang',id=name=>file+'#'+name
const pos=(line,column=1)=>({file,line,column,end:line})
const plugin={id:'lang-demo',manifest:{kind:'language'}}
const index=sourceIndex({[file]:'invoke(cb)\n🟠 work() wait()\nother()'})
const from=id('invoke'), to=id('cb')
const range={...pos(2,4),endColumn:10}
const step={...pos(1),from,kind:'argument',index:0,value:{symbol:to},expression:'cb',
  callback:{method:'invoke',receiver:{protocol:'gate'},argumentSite:pos(1,8)}}
const windowed=(ranges=[range])=>({...step,callback:{...step.callback,ranges}})
function model(row){
  const symbols=['invoke','cb','other'].map((name,i)=>({...pos(i+1),kind:'function',name,id:id(name),plugin:plugin.id}))
  const raw={symbols,anchors:[],syntax:{scopes:{},flow:[structuredClone(row)]}}
  const ir=normalize(plugin,raw,index,new Map(symbols.map(s=>[s.id,s])),'demo')
  const facts={...emptyFacts('demo'),symbols:ir.symbols,files:[{file,hash:hash('src')}]}
  const p=sealFacts(facts,new Map([[file,{ir,plugin:plugin.id}]]))
  assert.deepEqual(p.calls,[])
  assert.equal(p.uncertainties.length,1)
  return p.uncertainties[0]
}

test('A witnessed callback window belongs only to the supplied function',()=>{
  const u=model(windowed())
  assert.deepEqual(u.evidence.dispatchWindows,[{target:to,ranges:[range]}])
  assert.deepEqual(u.evidence.flow.targets,[to])
  assert.equal(u.evidence.flow.callback.method,'invoke')
  assert.equal(u.evidence.candidateSetClosed,false)
  for (const ranges of [[],[range,range],[{...range,endColumn:4}],[{...range,endColumn:99}],
    [{...pos(3),endColumn:2}],Array(17).fill(range)])
    assert.throws(()=>model(windowed(ranges)),{code:'PLUGIN_CONTRACT'})
  for(const value of [{unknown:true},{owner:from,index:0},{symbol:to,imported:true},{symbol:id('missing')}])
    assert.throws(()=>model({...windowed(),value}),{code:'PLUGIN_CONTRACT'})
})

test('An unavailable callback remains reviewable without authority to approve a different target',()=>{
  const symbols=new Map([[to,{id:to,kind:'function'}]])
  const extra={calls:[{from,to}]}
  for (const value of [{unknown:true},{owner:from,index:0,stable:true}]) {
    const u=model({...step,value})
    assert.deepEqual(u.evidence.flow.targets,[])
    assert.equal(u.evidence.flow.callback.protocol,'gate')
    assert.equal(needsHuman(u,'resolved',null,null,extra),true)
    assert.equal(needsHuman(u,'dismissed',null,null,{}),true)
    assert.throws(()=>checkCompletion(u,'resolved',extra,symbols),{code:'INVALID_RESOLUTION'})
    assert.throws(()=>checkCompletion(u,'partial',extra,symbols),{code:'INVALID_RESOLUTION'})
  }
  const wrong={calls:[{from,to:id('other')}]}
  assert.throws(()=>checkCompletion(model(step),'partial',wrong,symbols),{code:'INVALID_RESOLUTION'})
  checkCompletion(model(windowed()),'partial',extra,symbols)
  checkCompletion(model(step),'resolved',extra,symbols)
})
