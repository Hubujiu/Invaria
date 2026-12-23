import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/fn.demo', hash = 'a'.repeat(64)
const use = "{...site,from:symbol.id,kind:'invoke',expressionHash:'"+hash+
  "',value:{symbol:a.id},alternatives:[{symbol:b.id}]}"
const demo = readFileSync(new URL('../../examples/plugins/language.mjs',import.meta.url),'utf8')
const source = (flow=use,reason=",expressionHash:'"+hash+"'")=>demo.slice(0,demo.indexOf('  return {\n    symbols:[symbol]'))+`
  const a={...symbol,id:file+'#a',name:'a'}, b={...symbol,id:file+'#b',name:'b'}
  return {
    symbols:[symbol,a,b],anchors:[],syntax:{scopes:{},flow:[${flow}]},
    uncertainties:[{site,enclosing:symbol.id,kind:'dynamic-dispatch',
      subject:{kind:'call',effectBound:'may-call'},reason:{code:'OPEN',summary:'unknown'${reason}},
      evidence:{candidates:[],candidateSetClosed:false}}]
  }
}`
const shared = check=>()=>fixture({[file]:'send'},async(root,put)=>{
  const ask = (name,args={})=>bus.dispatch(name,args,{root})
  await ask('sync')
  const load = async body=>{
    put({'lang.mjs':body})
    await ask('plugin install',{source:'lang.mjs'})
    const {facts} = await ask('facts')
    await ask('plugin remove',{id:'lang-demo'})
    assert.deepEqual(facts.calls,[])
    const [u] = facts.uncertainties
    assert.equal(u.evidence.candidateSetClosed,false)
    return u.evidence.flow
  }
  return check(load)
})

test('only alternatives on one witnessed use can be joined, without manufacturing calls',shared(async load=>{
  const both = await load(source())
  assert.deepEqual(both.targets,[file+'#a',file+'#b'])
  assert(!both.parameter)
  assert.equal(both.open,true)
  const one = await load(source(use.replace(',alternatives:[{symbol:b.id}]','')))
  assert.deepEqual(one.targets,[file+'#a'])
  assert.notEqual(one.digest,both.digest)
  assert.equal(await load(source(use,'')),undefined)
  assert.equal(await load(source(use,",expressionHash:'"+'b'.repeat(64)+"'")),undefined)
  assert.equal(await load(source(use+','+use)),undefined)
  const disjoint = await load(source(use+','+use.replace(hash,'c'.repeat(64))))
  assert.equal(disjoint.digest,both.digest)
}))

test('a malformed alternative, missing owner, overlarge union or unproven direct access is rejected',shared(async load=>{
  for (const bad of [
    use.replace('symbol:b.id','symbol:a.id'),use.replace('symbol:b.id','literal:true'),
    use.replace('symbol:b.id',"owner:file+'#missing',index:1"),
    use.replace('[{symbol:b.id}]',"Array.from({length:16},(_,i)=>({symbol:file+'#x'+i}))"),
    use.replace("kind:'invoke'","kind:'receiver',operation:{kind:'read',method:'get',certainty:'direct'}")
  ]) await assert.rejects(load(source(bad)),{code:'PLUGIN_CONTRACT'})
}))
