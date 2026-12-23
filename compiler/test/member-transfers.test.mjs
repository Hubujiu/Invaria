import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool = new WorkerPool()
test.after(()=>pool.close())

const owner='src/route.py', patch='src/extension.py', alias='src/facade.py'
const source = {
  [owner]:`outbox={}
class Route:
    def publish(self): outbox[0]='sent'
    def send(self): self.publish()
`,
  [alias]:'from route import Route\n',
  'src/public.py':'from facade import Route as Service\n',
  'src/update.py':`def replace(target, value): target.publish=value
def install(target, value): target.preview=value
`,
  'src/relay.py':`from update import replace
def relay(value, subject):
    replace(subject,value)
`,
  [patch]:''
}
const prelude = `from update import replace, install
from route import Route
def other(self): pass
`
const start=owner+'#Route.send', to=owner+'#Route.publish'

for (const [name,code,withdraw] of [
  ['local relay','def apply(t): replace(t,other)\napply(Route)',true],
  ['nested relay','from relay import relay\ndef apply(t): relay(other,t)\napply(Route)',true],
  ['keyword relay','def apply(t): replace(value=other,target=t)\napply(t=Route)',true],
  ['named import chain','from public import Service\nreplace(Service,other)',true],
  ['unexported namespace','from facade import Route as S\nreplace(S,other)',true],
  ['qualified path',"from unittest.mock import patch\npatch('facade.Route.publish', other).start()",true],
  ['recursive relay','def apply(t):\n    if ready: apply(t)\n    else: replace(t,other)\napply(Route)',true],
  ['different slot','def apply(t,body): replace(t,body)\napply(other,Route)',false],
  ['different member','def apply(t): install(t,other)\napply(Route)',false],
  ['different owner','class Peer: pass\ndef apply(t): replace(t,other)\napply(Peer)',false]
]) test('type member review follows only implicated calls and bindings / '+name,()=>fixture(source,
  async(root,put)=>{
    const ask=(cmd,args={})=>pool.run(()=>bus.dispatch(cmd,args,{root,actor:'human'}))
    const initial=await ask('sync')
    const {facts}=await ask('facts')
    const {id}=facts.uncertainties.find(u=>u.enclosing===start && u.subject.kind==='call')
    const status=async()=>(await ask('uncertainty inspect',{id})).uncertainty.status
    const writes=async()=>(await ask('effects',{start,view:'confirmed',kind:'write'})).items.map(i=>i.binding)
    await ask('uncertainty resolve',{id,to,rationale:'The installed version uses its original method.'})
    assert.deepEqual(await writes(),[owner+'#outbox'])
    put({[patch]:prelude+code+'\n'})
    const {factsSha,stale}=await ask('sync')
    const changed=(await ask('facts')).facts
    assert.deepEqual(changed.parseErrors,[])
    assert.equal(stale.includes(id),withdraw)
    assert.equal(await status(),withdraw?'stale':'resolved')
    assert.deepEqual(await writes(),withdraw?[]:[owner+'#outbox'])
    assert(!changed.calls.some(edge=>edge.from===start))
    assert.equal(changed.exports[alias+'#Route'],undefined)
    assert.equal((await ask('sync',{full:true})).factsSha,factsSha)
    put({[patch]:''})
    assert.equal((await ask('sync')).factsSha,initial.factsSha)
    assert.equal(await status(),withdraw?'stale':'resolved')
  }))

test('changing just a namespace binding can invalidate but never grant a method review',()=>fixture({
  ...source, 'src/other.py':'class Route: pass\n',
  [alias]:'from other import Route\n',
  [patch]:prelude+'from public import Service\nreplace(Service,other)\n'
},async(root,put)=>{
  const ask=(cmd,args={})=>pool.run(()=>bus.dispatch(cmd,args,{root,actor:'human'}))
  const initial=await ask('sync')
  const {id}=(await ask('facts')).facts.uncertainties.find(u=>u.enclosing===start && u.subject.kind==='call')
  await ask('uncertainty resolve',{id,to,rationale:'Another class with the same name is patched.'})
  put({[alias]:source[alias]})
  const changed=await ask('sync')
  assert(changed.stale.includes(id))
  const {facts}=await ask('facts')
  const rows=facts.uncertainties.find(u=>u.id===id).evidence.flow.steps
  assert(rows.some(row=>row.file===alias && row.kind==='replace'))
  assert.equal((await ask('sync',{full:true})).factsSha,changed.factsSha)
  put({[alias]:'from other import Route\n'})
  assert.equal((await ask('sync')).factsSha,initial.factsSha)
  assert.equal((await ask('uncertainty inspect',{id})).uncertainty.status,'stale')
}))
