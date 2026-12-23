import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {parse} from '../cli.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/core/x.demo', member = file+'#Box.path', resource = member+'::file'
const entry = file+'#start'
const demo = readFileSync(new URL('../../examples/plugins/language.mjs',import.meta.url),'utf8')
const extension = demo.replace('symbols:[symbol],',`symbols:[symbol,
      {...site,id:file+'#Box.path',name:'Box.path',kind:'state',slot:{owner:'Box',member:'path',kind:'value'}},
      {...site,id:file+'#data',name:'data',kind:'state'}],
    syntax:{scopes:{},flow:[
      {...site,from:symbol.id,kind:'receiver',value:{symbol:file+'#Box.path'},
        operation:{kind:'read',method:'get',certainty:'direct'}},
      {...site,column:2,from:symbol.id,kind:'receiver',value:{symbol:file+'#Box.path'},
        operation:{kind:'write',method:'put',certainty:'open',resourceKind:'file',argumentSite:{...site,column:3}}},
      {...site,column:4,from:symbol.id,kind:'receiver',value:{literal:true},
        operation:{kind:'write',method:'put',certainty:'open',resourceKind:'file'}}
    ]},`).replace(/anchors:\[\{[^\n]+\}\]/,'anchors:[]')
const rule = (binding=resource,bindingMode='location',name='start')=>({id:'records',binding,bindingMode,owner:'core',public:[name]})
const run = check=>fixture({[file]:'send','custom.mjs':extension,'invaria.json':{modules:{core:'src/core'}}},async(root,put)=>{
  const ask = (name,args={},analysts)=>bus.dispatch(name,args,{root,analysts})
  await ask('sync',{initFromRepo:true})
  const install = ()=>ask('plugin install',{source:'custom.mjs'})
  await install()
  return check({ask,put,install,model:async()=>(await ask('model')).model})
})

test('a path read and an open write to its file are different operations with different policy targets',()=>
  run(async({ask,model})=>{
    const {facts} = await ask('facts')
    assert.deepEqual(facts.resources.map(r=>[r.id,r.location]),[[resource,{via:member,kind:'file'}]])
    assert.deepEqual(facts.accesses.map(a=>[a.kind,a.binding]),[['read',member]])
    const [named,unnamed] = facts.uncertainties
    assert.deepEqual(named.evidence.flow.targets,[resource])
    assert.deepEqual(named.evidence.flow.origins,[member])
    assert.equal(named.evidence.argumentSite.column,3)
    assert.deepEqual(unnamed.evidence.flow.targets,[])
    assert(!unnamed.subject.targetSymbol)
    const {name,args} = parse(['policy','set-entity','records','--binding-mode','location','--owner','core',
      '--binding',resource,'--public','start'])
    assert.deepEqual({...args},rule())
    await ask(name,args)
    const state = await model()
    assert.deepEqual(state.entities[0].targets,[entry])
    assert.equal(state.entities[0].bindingMode,'location')
    assert.equal(state.entities[0].binding,resource)
    assert(!state.diagnostics.some(d=>d.rule==='BINDING'))
    assert.equal(state.verdict,'blocked')
    assert.equal(state.uncertainties[0].scope,'CRITICAL_PROTECTED')
    assert.deepEqual(state.uncertainties[0].entities,['records'])
    const q = {start:entry,binding:'records'}
    assert.equal((await ask('effects',q)).total,0)
    const result = await ask('effects',{...q,view:'possible'})
    assert.deepEqual(result.items.map(item=>[item.binding,item.kind,item.entity]),[[resource,'write','records']])
    assert.deepEqual(result.items[0].location,{kind:'file',via:member})
    assert.equal(result.items[0].path[0].argumentSite.column,3)
    const issues = await ask('effects',{start:entry,view:'frontiers'})
    assert.equal(issues.items.find(r=>r.id===named.id).argumentSite.column,3)
    await ask(name,rule(member))
    assert.equal((await ask('effects',q)).staticTruth,'true')
    assert.equal((await ask('effects',{...q,view:'possible',kind:'write'})).total,0)
  }))

test('location binding is opt-in, exact and fail-closed for lost, ambiguous and ordinary declarations',()=>
  run(async({ask,put,install,model})=>{
    const set = async args=>{
      await ask('policy set-entity',args)
      return (await model()).diagnostics.map(d=>d.rule)
    }
    for (const bad of [rule(resource,'export'),rule(member,'export'),rule(file+'#data'),rule('core#Box.path'),rule(file+'#absent')]) {
      assert((await set(bad)).includes('BINDING'))
    }
    assert((await set(rule(resource,'location','Box.path'))).includes('ENTRY'))
    const {id,...location} = rule()
    await assert.rejects(ask('policy import',{policy:{modules:{core:'src/core'},entities:{records:{...location,bindingMode:'auto'}}}}),
      {code:'INVALID_POLICY'})
    assert(!(await set(rule())).includes('BINDING'))
    await ask('plugin remove',{id:'lang-demo'})
    put({'custom.mjs':extension.replace("resourceKind:'file'","resourceKind:'directory'")})
    await install()
    assert((await model()).diagnostics.some(d=>d.rule==='BINDING'))
    assert.equal((await model()).verdict,'blocked')
  }))

test('the host rejects forged locations, direct path effects and out-of-range argument evidence before publication',()=>
  run(async({ask,put,install})=>{
    await ask('plugin remove',{id:'lang-demo'})
    const {generationId} = await ask('status')
    for (const source of [
      extension.replace("name:'data'","name:'data',location:{kind:'file',via:'other'}"),
      extension.replace('exports:{',"exports:{[file+'#alias']:file+'#Box.path::file',"),
      extension.replace("value:{symbol:file+'#Box.path'}","value:{symbol:file+'#Box.path::file'}"),
      extension.replace("certainty:'open'","certainty:'direct'"),
      extension.replace('argumentSite:{...site,column:3}','argumentSite:{...site,column:1}'),
      extension.replace('argumentSite:{...site,column:3}','argumentSite:{...site,column:30}'),
      extension.replace("value:{literal:true}","value:{literal:true,symbol:'data'}"),
      extension.replace("literal:true","literal:false"),
      extension.replaceAll(",resourceKind:'file'",""),
      extension.replace("'#data'","'#Box.path::file'")
    ]) {
      put({'custom.mjs':source})
      await assert.rejects(install(),{code:'PLUGIN_CONTRACT'})
      assert.equal((await ask('status')).generationId,generationId)
    }
  }))

test('a directory observation on a stored file handle cannot be approved as a byte write',()=>
  run(async({ask,put,install})=>{
    await ask('plugin remove',{id:'lang-demo'})
    const source = extension.replace("member:'path',kind:'value'","member:'path',kind:'file'")
      .replace("resourceKind:'file'","resourceKind:'directory'")
    put({'custom.mjs':source})
    await install()
    const {facts} = await ask('facts')
    const u = facts.uncertainties.find(item=>item.site.column===2)
    assert.deepEqual(u.evidence.flow.targets,[member+'::directory'])
    assert.deepEqual(facts.resources.map(r=>r.location),[{via:member,kind:'directory'}])
    const input = {id:u.id,kind:'write',binding:member,rationale:'Synthetic domain check.'}
    await assert.rejects(ask('uncertainty resolve',input),{code:'INVALID_RESOLUTION'})
    await ask('uncertainty resolve',{...input,binding:member+'::directory'})
    assert.equal((await ask('effects',{start:entry,kind:'write',binding:member})).total,0)
    assert.equal((await ask('effects',{start:entry,kind:'write',binding:member+'::directory'})).total,1)
  }))

test('a host-derived location cannot supply a second value transfer in either order',()=>
  run(async({ask,put,install})=>{
    const extra = "{...site,column:5,from:symbol.id,kind:'receiver',value:{symbol:file+'#Box.path::file'},"+
      "operation:{kind:'read',method:'get',certainty:'open',resourceKind:'directory'}}"
    for (const source of [extension.replace('flow:[','flow:['+extra+','),
      extension.replace(']},exports:',','+extra+']},exports:')]) {
      assert(source.includes(extra))
      await ask('plugin remove',{id:'lang-demo'})
      put({'custom.mjs':source})
      await install()
      const {facts} = await ask('facts')
      assert.deepEqual(facts.resources.map(r=>r.id),[resource])
      const read = facts.uncertainties.find(u=>u.subject.effectBound==='may-read')
      assert.deepEqual(read.evidence.flow.targets,[])
      assert(!read.subject.targetSymbol)
    }
  }))

const deferred = demo.replace('symbols:[symbol],',`symbols:[symbol,
    {...site,id:file+'#producer',name:'producer',kind:'function'},
    {...site,id:file+'#resume',name:'resume',kind:'function',inlineIn:file+'#producer'},
    {...site,id:file+'#data',name:'data',kind:'state'}],
  syntax:{scopes:{},flow:[
    {...site,from:file+'#producer',kind:'store',to:file+'#producer',channel:'iterator',
      key:'sync',value:{symbol:file+'#resume',declared:true}},
    {...site,column:2,from:symbol.id,kind:'invoke',channel:'iterator',key:'sync',
      expression:'advance',value:{result:file+'#producer'}},
    {...site,column:3,from:symbol.id,kind:'invoke',channel:'iterator',key:'async',
      expression:'wrong protocol',value:{result:file+'#producer'}},
    {...site,column:4,from:symbol.id,kind:'invoke',channel:'iterator',
      expression:'wrong producer',value:{result:symbol.id}},
    {...site,from:file+'#resume',kind:'receiver',value:{symbol:file+'#data'},
      operation:{kind:'write',method:'put',certainty:'direct'}}
  ]},`).replace(/anchors:\[\{[^\n]+\}\]/,'anchors:[]')

test('iterator ports distinguish creation, the consuming protocol and the resumable body',()=>
  run(async({ask,put,install})=>{
    await ask('plugin remove',{id:'lang-demo'})
    put({'custom.mjs':deferred})
    await install()
    const {facts} = await ask('facts')
    assert.equal(facts.uncertainties.length,1)
    const [u] = facts.uncertainties
    assert.equal(u.reason.expression,'advance')
    assert.equal(u.reason.code,'ITERATOR_BODY')
    assert.equal(u.evidence.candidateSetClosed,false)
    assert.equal(u.evidence.flow.consumption,'sync')
    assert.equal(u.evidence.flow.steps[0].channel,'iterator')
    assert.equal(u.evidence.flow.steps[0].selected,true)
    assert.deepEqual(u.evidence.flow.targets,[file+'#resume'])
    assert.deepEqual(facts.calls,[])
    for (const start of [entry,file+'#producer']) assert.equal((await ask('effects',{start})).total,0)
    assert.equal((await ask('effects',{start:file+'#producer',view:'possible'})).total,0)
    const {items} = await ask('effects',{start:entry,view:'possible'})
    assert.deepEqual(items.map(r=>[r.kind,r.binding]),[['write',file+'#data']])
    assert.equal(items[0].path[0].consumption,'sync')
    assert.equal((await ask('effects',{start:entry,view:'frontiers'})).items[0].consumption,'sync')
    await ask('plugin remove',{id:'lang-demo'})
    const {generationId} = await ask('status')
    for (const source of [
      deferred.replace("key:'sync'","key:'other'"),
      deferred.replace("to:file+'#producer'","to:symbol.id"),
      deferred.replace("symbol:file+'#resume'","symbol:file+'#producer'"),
      deferred.replace("inlineIn:file+'#producer'","inlineIn:symbol.id"),
      deferred.replace('declared:true','imported:true'),
      deferred.replace("result:file+'#producer'","symbol:file+'#producer'"),
      deferred.replace("result:file+'#producer'","registry:file+'#producer',channel:'iterator'"),
      deferred.replace("result:file+'#producer'","result:file+'#producer',resourceKind:'file'"),
      deferred.replace("kind:'invoke'","kind:'result'")
    ]) {
      put({'custom.mjs':source})
      await assert.rejects(install(),{code:'PLUGIN_CONTRACT'})
      assert.equal((await ask('status')).generationId,generationId)
    }
  }))
