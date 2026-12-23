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
