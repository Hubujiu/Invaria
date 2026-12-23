import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const go = body=>`package example
var red = map[int]int{}
var blue = map[int]int{}
func fill(){ red[1]=1 }
func drop(){ blue[2]=2 }
func invoke(f func()){ f() }
func relay(f func(), flag bool){ ${body} }
func left(){ relay(fill,true) }
func right(){ relay(drop,false) }`

const java = body=>`package example;
import java.util.HashMap;
class Store {
    static final HashMap<Integer,Integer> red = new HashMap<>();
    static final HashMap<Integer,Integer> blue = new HashMap<>();
    static void fill(){ red.clear(); }
    static void drop(){ blue.clear(); }
    static void invoke(Runnable f){ f.run(); }
    static void relay(Runnable f, boolean flag){ ${body} }
    static void left(){ relay(Store::fill,true); }
    static void right(){ relay(Store::drop,false); }
}`

const file = ext=>'src/Store.'+ext
const sample = (ext,source,check)=>fixture({[file(ext)]:source},async(root,put)=>{
  const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  const projection = async()=>(await run('projection')).projection
  const dispatch = async()=>(await projection()).uncertainties.find(u=>u.enclosing.endsWith('#invoke') &&
    u.evidence.flow?.role==='invoke').evidence.flow
  async function writes(start) {
    const result = await run('effects',{start,kind:'write',view:'possible'})
    assert.equal(result.complete,false)
    assert.equal(result.possibleTruncated,false)
    assert.equal((await run('effects',{start,kind:'write'})).total,0)
    return result.items.map(i=>i.binding.split('#')[1]).sort()
  }
  await run('sync')
  return check({run,projection,dispatch,writes,put})
})

for (const [ext,source] of [['go',go('alias:=f; invoke(alias)')],['java',java('Runnable alias=f; invoke(alias);')]]) {
  test(ext+': an unchanged callback can be forwarded through a local alias',()=>
    sample(ext,source,async({dispatch,writes})=>{
      assert.deepEqual((await dispatch()).parameter,{owner:file(ext)+'#invoke',index:0})
      assert.deepEqual(await writes('left'),['red'])
      assert.deepEqual(await writes('right'),['blue'])
    }))
}

const union = ['blue','red']
test('Go retains open callback candidates after possible reassignment, address taking and capture',()=>
  sample('go',go('invoke(f)'),async({run,projection,dispatch,writes,put})=>{
    assert.deepEqual(await writes('left'),['red'])
    for (const body of [
      'if flag { f=drop }; invoke(f)',
      'g:=f; if flag { g=drop }; invoke(g)',
      'g:=f; if flag { p:=& /* address */ (g); *p=drop }; invoke(g)',
      'if flag { p:=&f; *p=drop }; invoke(f)',
      'if flag { func(){ f=drop }() }; invoke(f)',
      'if flag { (f)=drop }; invoke(f)',
      'for flag { f=drop; break }; invoke(f)',
      'for _,f=range []func(){drop}{}; invoke(f)',
      'ch:=make(chan func(),1); ch<-drop; select {case f=<-ch: default:}; invoke(f)'
    ]) {
      put({[file('go')]:go(body)})
      await run('sync')
      assert.equal((await dispatch()).parameter,undefined,body)
      assert.deepEqual(await writes('left'),union,body)
    }
    const incremental = await projection()
    await run('sync',{full:true})
    assert.deepEqual(await projection(),incremental)
    put({[file('go')]:go('invoke(f)')})
    await run('sync')
    assert.deepEqual(await writes('left'),['red'])
  }))
