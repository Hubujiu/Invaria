import assert from 'node:assert/strict'
import test from 'node:test'
import {emptyFacts,normalize,sourceIndex} from '../core/facts.mjs'
import {bindValueFlow} from '../core/value-flow.mjs'

const file='src/source.demo', client='src/consumer.peer'
const id=name=>file+'#'+name
const at=(file,line)=>({file,line,column:1,end:line})
const source=sourceIndex({[file]:'first\nsecond\nrelay(x=first)\ninvoke(x)\nmake\nFactory',[client]:'incoming\nexternal'})
const entry=client+'#incoming', other=client+'#external', owner=id('relay'), alias=file+'#exported'
const call={...at(client,1),from:entry,to:owner}
const shape={...call,to:alias,imported:true,positional:0}
const argument={...call,to:alias,imported:true,kind:'argument',index:0,value:{symbol:id('second'),imported:true}}
const symbol=(file,name,line,end=line)=>({...at(file,line),id:file+'#'+name,name,end,kind:'function'})
const symbols=[symbol(file,'first',1),symbol(file,'second',2),symbol(file,'relay',3,4),
  symbol(file,'make',5),{...symbol(file,'Factory',6),kind:'type'},
  symbol(client,'incoming',1),symbol(client,'external',2)]
const byId=new Map(symbols.map(s=>[s.id,s]))

// The caller and the declaration deliberately use independent language IDs.
// Neither parser supplies the linked target of the imported call.
function read({shapes=[shape],args=[],calls=[call],keyword,stable=true,slot=0,generated=false}={}) {
  const ir=(path,plugin,syntax)=>normalize({id:plugin,manifest:{kind:'language'}},
    {symbols:symbols.filter(s=>s.file===path),anchors:[],syntax:{scopes:{},...syntax}},source,byId,'test')
  const actual=ir(client,'lang-peer',{flow:args,callShapes:shapes})
  const use={...at(file,4),from:owner,kind:'invoke',value:{owner,index:slot,...(keyword&&{keyword}),...(stable&&{stable})}}
  const fallback={...at(file,3),from:owner,to:owner,kind:'default',index:slot,value:{symbol:id('first')}}
  const flow=[fallback,use]
  if (generated) {
    fallback.value={result:id('make')}
    fallback.sourceGuards=[{owner:id('Factory'),members:['make']}]
    flow.push({...at(file,5),from:id('make'),kind:'result',value:{symbol:id('first')}})
  }
  const declaration=ir(file,'lang-demo',{flow})
  const language=new Map([[file,{ir:declaration,plugin:'lang-demo'}],[client,{ir:actual,plugin:'lang-peer'}]])
  const u={site:at(file,4),enclosing:owner,reason:{},subject:{kind:'call',effectBound:'may-call'},evidence:{}}
  const facts={...emptyFacts('test'),symbols,exports:{[alias]:owner,[id('second')]:id('second')},calls:structuredClone(calls),uncertainties:[u],
    files:[file,client].map(file=>({file,hash:source.fileHash(file)}))}
  bindValueFlow(facts,language,()=>undefined)
  assert.deepEqual(facts.calls,calls)
  return u.evidence.flow
}

test('a fixed argument list selects the default across independent language plugins',()=>{
  for (const item of [shape,{...shape,positional:1,absent:[0]}]) {
    const flow=read({shapes:[item]})
    assert.deepEqual(flow.targets,[id('first')])
    assert.deepEqual(flow.parameter,{owner,index:0})
    assert(!flow.inputGaps)
    assert.deepEqual(flow.steps,[{...call,kind:'default',source:id('first'),index:0}])
  }
  const named={...shape,keywords:['x']}
  const args=[{...argument,index:'x'}]
  const positional=read({shapes:[named],args})
  assert.deepEqual(positional.targets,[id('first')])
  assert.equal(positional.steps[0].kind,'default')
  for (const params of [{keyword:'x'},{slot:'x'}]) {
    const supplied=read({shapes:[named],args,...params})
    assert.deepEqual(supplied.targets,[id('second')])
    assert.equal(supplied.steps[0].kind,'argument')
    assert(!supplied.inputGaps)
  }
})

test('a consumed guarded result keeps its original producer without granting a parameter projection',()=>{
  const flow=read({generated:true})
  assert.deepEqual(flow.targets,[id('first')])
  assert(!flow.inputGaps)
  assert(!flow.parameter)
  assert.deepEqual(flow.steps.map(s=>[s.from,s.source]),[[owner,id('make')],[id('make'),id('first')]])
  for (const shapes of [[],[{...shape,positional:1}]]) {
    const unknown=read({generated:true,shapes})
    assert(unknown.unboundInputs)
    assert.deepEqual(unknown.inputGaps.map(g=>g.from),[entry])
  }
  const supplied=read({generated:true,shapes:[{...shape,positional:1}],args:[argument]})
  assert.deepEqual(supplied.targets,[id('second')])
  assert(!supplied.origins.includes(id('make')))
  const incoming={...at(client,2),from:other}
  const mixed=read({generated:true,shapes:[shape,{...shape,...incoming,positional:1}],
    calls:[call,{...call,...incoming}],args:[{...argument,...incoming}]})
  assert.deepEqual(mixed.targets,[id('first'),id('second')])
  assert(mixed.unboundInputs)
  assert(!mixed.parameter)
})

test('only one matching static call and one consistent shape can bind a default',()=>{
  for (const input of [
    {shapes:[]},{shapes:[{...shape,positional:1}]},{shapes:[{...shape,to:file+'#missing'}]},
    {shapes:[{...shape,from:client+'#<module>'}]},{shapes:[{...shape,...at(client,2),from:other}]},
    {shapes:[shape,{...shape,positional:1}]},{shapes:[{...shape,keywords:['x']}],keyword:'x'},
    {shapes:[{...shape,positional:1,keywords:['x']}],keyword:'x'},
    {stable:false},{calls:[call,{...call,to:id('second')}]}
  ]) {
    const flow=read(input)
    assert(!flow.parameter)
    assert(flow.unboundInputs)
    assert.deepEqual(flow.inputGaps.map(g=>[g.kind,g.from,g.owner]),[['argument',entry,owner]])
  }
  for (const item of [shape,{...shape,positional:1,absent:[0]}]) {
    const conflict=read({shapes:[item],args:[argument]})
    assert(!conflict.parameter)
    assert(conflict.unboundInputs)
    assert.deepEqual(conflict.targets,[id('first'),id('second')])
  }
  const unlinked=read({calls:[]})
  assert(!unlinked.parameter)
  assert(!unlinked.steps.some(s=>s.from===entry))
})

test('argument lists are parser-owned, bounded by their lexical scope and internally consistent',()=>{
  for (const bad of [
    {positional:-1},{positional:0.5},{positional:Number.MAX_SAFE_INTEGER+1},
    {absent:[0]},{positional:1,absent:[-1]},{positional:1,absent:[0,0]},{positional:1,absent:[1]},
    {keywords:['x','x']},{keywords:['']},{keywords:[]},{absent:[]},{from:other},{from:id('relay')},
    {line:2,end:2},{to:'local'},{claimed:true}
  ]) assert.throws(()=>read({shapes:[{...shape,...bad}]}),{code:'PLUGIN_CONTRACT'})
})
