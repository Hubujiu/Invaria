import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

test('Python result operations require a call shape accepted by the actual local or imported provider',()=>{
  const declarations='entries={}\nitems=[]\nseen=set()\n'
  const calls=`def no_key(): return entries.pop()
def two_indices(): return items.pop(0, 1)
def set_index(): return seen.pop(0)
def keyword(): return entries.pop(key=1)
def spread(args): return items.pop(*args)
def no_default_key(): return entries.setdefault()
def extra_key(): return entries.popitem(0)
`
  const provider='src/store.py', consumer='src/use.py'
  return fixture({[provider]:declarations+calls,[consumer]:'from store import entries, items, seen\n'+calls},
    async(root,put)=>{
      const ask=(cmd,args={})=>bus.dispatch(cmd,args,{root})
      await ask('sync')
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      assert.deepEqual(facts.accesses,[])
      assert.deepEqual((await ask('model')).model.accesses,[])
      for (const file of [provider,consumer]) for (const [,name] of calls.matchAll(/def (\w+)/g))
        assert(facts.uncertainties.some(u=>u.enclosing===file+'#'+name && u.subject.kind==='call'),name)

      // The same imported call can become supported without editing its file.
      put({[provider]:declarations.replace('entries={}','entries=[]')})
      const {factsSha}=await ask('sync')
      assert.equal(factsSha,(await ask('sync',{full:true})).factsSha)
      const {model}=await ask('model')
      assert.deepEqual(model.accesses.map(a=>[a.from,a.kind,a.binding]),[
        [consumer+'#no_key','read',provider+'#entries'],
        [consumer+'#no_key','write',provider+'#entries']
      ])
    })
})
