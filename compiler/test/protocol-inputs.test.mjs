import assert from 'node:assert/strict'
import test from 'node:test'
import {emptyFacts,normalize,sourceIndex} from '../core/facts.mjs'
import {bindValueFlow} from '../core/value-flow.mjs'
import {hash} from '../core/util.mjs'

const file='src/entry.demo', patch='src/edit.demo'
const plugin={id:'lang-demo',manifest:{kind:'language'}}
const source=sourceIndex({[file]:'entry\nmake\nbody\nClass',[patch]:'patch'})
const point=(line,end=line)=>({file,line,column:1,end})
const id=name=>file+'#'+name
const symbols=['entry','make','body','Class'].map((name,i)=>({...point(i+1,i===1?3:i+1),name,id:id(name),
  kind:i===3?'type':'function',plugin:plugin.id}))
const consumerProtocol={protocol:'collection',member:'collect'}
const invoke={...point(1),kind:'invoke',from:id('entry'),channel:'iterator',key:'sync',value:{result:id('make')},consumerProtocol}
const producer={...point(3),kind:'store',from:id('make'),to:id('make'),channel:'iterator',key:'sync',
  value:{symbol:id('body'),declared:true}}
const replacement={file:patch,from:patch+'#<module>',line:1,column:1,end:1,kind:'replace',key:'collect',
  value:{protocol:'collection'}}

function syntax(rows,declarations=[]) {
  const ir = {symbols:structuredClone(declarations),anchors:[],syntax:{scopes:{},flow:structuredClone(rows)}}
  return normalize(plugin,ir,source,new Map(ir.symbols.map(s=>[s.id,s])),'demo')
}

function consume(edit,extension=plugin.id,content='edit') {
  const ir=syntax([invoke,producer],symbols)
  const facts={...emptyFacts('demo'),symbols:ir.symbols,files:[{file,hash:hash('src')},{file:patch,hash:hash(content)}]}
  const language=new Map([[file,{ir,plugin:plugin.id}],
    [patch,{ir:syntax(edit ? [edit] : []),plugin:extension}]])
  const seen=[]
  bindValueFlow(facts,language,()=>undefined,(_,__,flow)=>seen.push(flow))
  assert.deepEqual(facts.calls,[])
  assert.deepEqual(facts.accesses,[])
  assert.equal(seen.length,1)
  return seen[0]
}

test('consumer protocol withdrawal keeps an open boundary and tracks edits of the exact replacement',()=>{
  const initial=consume()
  assert.equal(initial.consumption,'sync')
  assert.deepEqual(initial.targets,[id('body')])
  for (const edit of [replacement,{...replacement,key:undefined}]) {
    const changed=consume(edit)
    assert.equal(changed.open,true)
    assert.equal(changed.consumption,'sync')
    assert.deepEqual(changed.targets,[])
    assert.equal(changed.steps[0].kind,'replace')
    assert.notEqual(changed.digest,initial.digest)
    assert.notEqual(consume(edit,plugin.id,'different').digest,changed.digest)
  }
  assert.deepEqual(consume(replacement,'lang-other'),initial)
  assert.deepEqual(consume({...replacement,key:'other'}),initial)
  assert.deepEqual(consume({...replacement,value:{protocol:'other'}}),initial)
})

test('only a consumer can guard a protocol and member views cannot masquerade as ordinary inputs',()=>{
  const arg={...point(1),from:id('entry'),kind:'argument',to:id('make'),index:0,
    memberView:'type',value:{symbol:id('Class')}}
  const use={...point(2),from:id('make'),kind:'replace',value:{owner:id('make'),index:0},memberView:'type',key:'send'}
  syntax([arg,use],symbols)
  const protocolArg={...arg,value:{protocol:'collection'}}
  syntax([protocolArg,use],symbols)
  for (const bad of [{...invoke,channel:'await',key:undefined},{...invoke,key:'enter'},
    {...protocolArg,memberView:undefined},{...protocolArg,memberView:'own'},
    {...protocolArg,memberView:'project'},{...protocolArg,declared:true},
    {...producer,consumerProtocol},{...arg,consumerProtocol},{...arg,declared:true},
    {...arg,memberView:'project'},{...arg,value:{symbol:id('entry')}},{...use,memberView:'own'},
    {...use,memberView:'project'},{...use,value:{symbol:id('Class')}},{...arg,baseDepth:1},
    {...invoke,baseDepth:1},{...use,baseDepth:13}])
    assert.throws(()=>syntax([bad],symbols),{code:'PLUGIN_CONTRACT'})
})
