import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const file='src/store.py', patch='src/patch.py', helper='src/replacements.py'
const service=`red={}
blue={}
class Store:
    def submit(self, mode):
        if mode=='write': red[1]=1
        else: blue[1]=1
    def touch(self): self.submit('write')
def other(self, mode): blue[1]=1
`
const target=file+'#Store.submit', start=file+'#Store.touch'
const run=(files,check)=>()=>fixture(files,async(root,put)=>{
  const ask=(name,args={})=>pool.run(()=>bus.dispatch(name,args,{root,actor:'human'}))
  const scan=async(changes={},full=false)=>{
    put(changes)
    const {factsSha,stale}=await ask('sync',{full})
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const keys=facts.anchors.filter(a=>a.file===patch).flatMap(a=>a.mutates??[])
    return {factsSha,stale,facts,keys}
  }
  await check(await scan(),{ask,scan})
})

for(const [name,change] of [
  ['local helper',{[file]:service+'def swap(t): t.submit=other\nswap(Store)\n'}],
  ['imported helper',{[file]:service+'from replacements import swap\nswap(Store, other)\n',
    [helper]:'def swap(t, value): t.submit=value\n'}],
  ['qualified mock target',{[patch]:"from unittest.mock import patch\nfrom store import other\npatch('store.Store.submit',other).start()\n"}],
  ['literal dictionary of mock members',{[patch]:"from unittest.mock import patch\nfrom store import other\npatch.multiple('store.Store',**{'submit':other}).start()\n"}],
  ['qualified mock target with multiple members',{[patch]:"from unittest.mock import patch\nfrom store import other\npatch.multiple('store.Store',submit=other).start()\n"}]
]) test(name+' invalidates a reviewed method without reviving the review on undo',run({[file]:service},
  async({facts,factsSha},{ask,scan})=>{
    const {id}=facts.uncertainties.find(u=>u.enclosing===start && u.subject.kind==='call')
    const status=async()=>(await ask('uncertainty inspect',{id})).uncertainty.status
    const writes=async view=>(await ask('effects',{start,kind:'write',view})).items.map(i=>i.binding)
    await ask('uncertainty resolve',{id,to:target,rationale:'Review of the original method.'})
    assert.deepEqual(await writes('confirmed'),[file+'#red'])
    const changed=await scan(change)
    assert(changed.stale.includes(id))
    assert.deepEqual(await writes('confirmed'),[])
    assert.deepEqual(await writes('possible'),[])
    if (change[patch]) {
      assert(changed.keys.includes('import:store#Store.submit'))
      assert(changed.keys.includes(target))
    } else if (change[helper]) {
      assert(changed.facts.anchors.some(a=>a.forwardedImports?.origins.some(([i,s])=>i===0 && s===file+'#Store')))
    } else assert(changed.facts.anchors.some(a=>a.mutates?.includes(target)))
    assert.equal((await scan({},true)).factsSha,changed.factsSha)
    const restore=Object.fromEntries(Object.keys(change).map(path=>[path,path===file ? service : null]))
    assert.equal((await scan(restore)).factsSha,factsSha)
    assert.equal(await status(),'stale')
    assert.deepEqual(await writes('confirmed'),[])
  }))

test('patch strings depend on one importable module and retain their original spelling',run({
  [patch]:`from unittest.mock import patch as change
change('backend.store.Store.submit', other).start()
change('backend.store.Store.inert', other)
`
},async({keys},{scan})=>{
  const spelling='import:backend#store.Store.submit'
  const source='src/backend/store.py', shadow='src/backend/store/__init__.py'
  assert.deepEqual(keys,[spelling])
  for (const [changes,expected] of [
    [{[source]:service},[spelling,source+'#Store.submit']],
    [{[shadow]:service},[spelling]],
    [{[source]:null},[spelling,shadow+'#Store.submit']],
    [{[shadow]:null},[spelling]]
  ]) {
    const state=await scan(changes)
    assert.deepEqual(state.keys,expected)
    assert.equal(state.factsSha,(await scan({},true)).factsSha)
  }
}))

const imported='from store import Store, other\n'
for(const [name,code,field] of [
  ['implementation','Store.submit.__code__=other.__code__','__code__'],
  ['aliased defaults','fn=Store.submit\nfn.__defaults__=("read",)','__defaults__'],
  ['reflective keyword defaults',"setattr(Store.submit, '__kwdefaults__', {})",'__kwdefaults__'],
  ['qualified patch',"from unittest.mock import patch\npatch('store.Store.submit.__code__',other.__code__).start()",'__code__']
]) test('a change to the '+name+' revokes review while retaining the full assignment',run({[file]:service},
  async({facts},{ask,scan})=>{
    const {id}=facts.uncertainties.find(u=>u.enclosing===start && u.subject.kind==='call')
    await ask('uncertainty resolve',{id,to:target,rationale:'Verified the original method.'})
    const note=await scan({[patch]:imported+"Store.submit.__doc__='new docs'\n"})
    assert(!note.stale.includes(id))
    assert.deepEqual((await ask('effects',{start,kind:'write',view:'confirmed'})).items.map(i=>i.binding),[file+'#red'])
    const next=await scan({[patch]:imported+code+'\n'})
    const mutations=next.facts.anchors.filter(a=>a.file===patch).flatMap(a=>a.memberMutations??[])
    const paths=mutations.map(([root,path])=>[root,...path].join('.'))
    assert(paths.includes(target))
    assert([...paths,...next.keys].includes(target+'.'+field))
    assert(next.stale.includes(id))
    for (const view of ['confirmed','possible'])
      assert.deepEqual((await ask('effects',{start,kind:'write',view})).items,[])
    assert.equal(next.factsSha,(await scan({},true)).factsSha)
  }))

const mutate='def swap(cls, value): cls.submit=value\n'
for (const guard of ['True','enabled']) test('an import in the same if '+guard+' arm can only withdraw a review',run({
  [file]:service,[helper]:mutate
},async({facts,factsSha},{ask,scan})=>{
  const {id}=facts.uncertainties.find(u=>u.enclosing===start && u.subject.kind==='call')
  await ask('uncertainty resolve',{id,to:target,rationale:'Original method verified.'})
  const body=imported+'if '+guard+':\n    from replacements import swap as alter\n    alter(Store, other)\n'
  const changed=await scan({[patch]:body})
  assert(changed.stale.includes(id))
  assert.deepEqual(changed.facts.calls,facts.calls)
  assert.deepEqual(changed.facts.exports,facts.exports)
  assert(changed.facts.anchors.some(a=>a.file===patch && a.forwardedImports?.target===helper+'#swap'))
  assert.deepEqual((await ask('effects',{start,kind:'write',view:'confirmed'})).items,[])
  assert.equal(changed.factsSha,(await scan({},true)).factsSha)
  assert.equal((await scan({[patch]:null})).factsSha,factsSha)
  assert.equal((await ask('uncertainty inspect',{id})).uncertainty.status,'stale')
}))

test('an absent, ambiguous, reordered or rebound conditional import cannot supply a mutation helper',run({
  [file]:service,[helper]:mutate
},async(_,{scan})=>{
  const imp='from replacements import swap', invoke='swap(Store, other)'
  const arm='if enabled:\n    '+imp+'\n    '+invoke+'\n'
  for (const code of [
    arm.replace('enabled','False'), arm.replace(invoke,'pass')+invoke+'\n',
    arm.replace(invoke,'pass')+'else:\n    '+invoke+'\n',
    'if enabled:\n    '+invoke+'\n    '+imp+'\n',
    arm.replace(invoke,'swap=another\n    '+invoke),
    arm+'else:\n    from different import swap\n',
    arm.replace(imp,'from unknown import swap')
  ]) {
    const result=await scan({[patch]:imported+code})
    assert(!result.facts.anchors.some(a=>a.file===patch && a.forwardedImports),code)
  }
  const shadow='src/replacements/__init__.py'
  const ambiguous=await scan({[patch]:imported+arm,[shadow]:mutate})
  assert(!ambiguous.facts.anchors.some(a=>a.file===patch && a.forwardedImports))
  assert.equal(ambiguous.factsSha,(await scan({},true)).factsSha)
  const concrete=await scan({[shadow]:null})
  assert(concrete.facts.anchors.some(a=>a.file===patch && a.forwardedImports?.target===helper+'#swap'))
  assert.equal(concrete.factsSha,(await scan({},true)).factsSha)
}))
