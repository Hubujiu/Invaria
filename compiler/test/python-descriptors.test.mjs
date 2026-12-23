import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/records.py'
const id = name=>file+'#'+name
const run = (source,verify)=>()=>fixture({[file]:source},async(root,put)=>{
  const ask = (cmd,args={},actor='human')=>bus.dispatch(cmd,args,{root,actor})
  const scan = async(full=false)=>{
    const {factsSha,stale} = await ask('sync',{full})
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const uses = facts.uncertainties.filter(u=>u.subject.propertyOperation)
    const targets = expr=>facts.uncertainties.find(u=>u.reason.expression===expr)?.evidence.flow?.targets
    return {uses,targets,stale,factsSha,facts}
  }
  await verify(await scan(),{scan,put,ask})
})
const decorated = `class Store:
    def load(self): pass
    def save(self,v): v()
    def remove(self): pass
    @property
    def attr(self): return self.load()
    @attr.setter
    def attr(self,v): self.save(v)
    @attr.deleter
    def attr(self): self.remove()
    def run(self,callback):
        old = self.attr
        self.attr = callback
        del self.attr
        self.attr += 1
        return old
    def demo(self): self.run(callme)
def callme(): pass
`

test('getter, setter and deleter remain separate open dispatches even at a compound assignment',
  run(decorated,async({uses,targets,facts},{ask})=>{
    assert.deepEqual(uses.toSorted((a,b)=>a.site.line-b.site.line || a.reason.code.localeCompare(b.reason.code))
      .map(u=>[u.subject.propertyOperation,u.reason.code,...u.evidence.flow.targets]),[
      ['read','ACCESSOR_GET',id('Store.attr@1')],
      ['write','ACCESSOR_SET',id('Store.attr@2')],
      ['write','ACCESSOR_DEL',id('Store.attr@3')],
      ['read','ACCESSOR_GET',id('Store.attr@1')],
      ['write','ACCESSOR_SET',id('Store.attr@2')]
    ])
    assert.equal(new Set(uses.map(u=>u.id)).size,5)
    assert(uses.every(u=>!u.evidence.candidateSetClosed && u.evidence.flow.open))
    assert(!facts.calls.some(c=>c.to.startsWith(id('Store.attr'))))
    assert.deepEqual(targets('self.load()'),[id('Store.load')])
    assert.deepEqual(targets('v()'),[id('callme')])
    for (const u of uses) {
      await assert.rejects(ask('uncertainty resolve',{id:u.id,to:u.evidence.flow.targets[0],
        rationale:'Synthetic review.'},'ai'),{code:'HUMAN_REQUIRED'})
    }
  }))

const explicit = `from builtins import property as descriptor
events = []
class Task:
    def acquire(self): events.append(1)
    def update(self, func): func()
    value = descriptor(acquire, fset=update)
    def read(self): return self.value
    def save(self):
        self.value: int
        self.value, self.value = first, second
        self.value = self.value = first
def first(): pass
def second(): pass
`

test('unpacking and chained stores retain distinct coordinates, annotations never invoke a setter',
  run(explicit,({uses,targets})=>{
    assert.deepEqual(targets('func()'),[id('first'),id('second')])
    const setters = uses.filter(u=>u.subject.propertyOperation==='write')
    assert.deepEqual(setters.map(u=>u.site.line),[10,10,11,11])
    assert.equal(new Set(setters.map(u=>[u.site.line,u.site.column].join())).size,4)
    assert(setters.every(u=>u.evidence.flow.targets[0]===id('Task.update')))
  }))

test('patching the descriptor or its callable independently expires an accepted dispatch',
  run(explicit,async({uses},{ask,put,scan})=>{
    const u = uses.find(u=>u.subject.propertyOperation==='read')
    const edits = 'src/edits.py'
    const writes = async()=> (await ask('effects',{start:id('Task.read'),kind:'write',view:'confirmed'})).items
    for (const update of ['Task.value=42','Task.acquire=print','del Task.value']) {
      assert.deepEqual(await writes(),[])
      await ask('uncertainty resolve',{id:u.id,to:id('Task.acquire'),rationale:'Synthetic local approval.'})
      assert.equal((await writes()).length,1)
      put({[edits]:'from records import Task\n'+update+'\n'})
      const next = await scan()
      assert(next.stale.includes(u.id),update)
      const flow = next.uses.find(p=>p.id===u.id).evidence.flow
      assert.deepEqual(flow.targets,[])
      assert(flow.steps.some(s=>s.kind==='replace' && s.file===edits))
      assert.equal(next.factsSha,(await scan(true)).factsSha)
      assert.deepEqual(await writes(),[])
      put({[edits]:null})
      assert.equal((await scan()).factsSha,(await scan(true)).factsSha)
      assert.deepEqual(await writes(),[])
    }
  }))

test('local stand-ins, duplicate bindings, invalid call shapes and interceptors provide no accessor target',
  run(`def property(f): return f
class Fake:
    @property
    def tag(self): pass
    def read(self): return self.tag
from builtins import property as desc
class Replaced:
    @desc
    def tag(self): pass
    tag = None
    def read(self): return self.tag
class Invalid:
    def invalid(self, value): pass
    tag = desc(fget=invalid)
    def read(self): return self.tag
class Intercepted:
    def __getattribute__(self,key): pass
    @desc
    def tag(self): pass
    def read(self): return self.tag
class Locked:
    def __delattr__(self, key): pass
    def remove(self): pass
    tag = desc(fdel=remove)
    def clear(self): del self.tag
`,({uses})=>{
    assert.deepEqual(uses.map(u=>u.enclosing),[id('Intercepted.read'),id('Locked.clear')])
    assert(!uses.some(u=>u.evidence.flow?.targets.length))
  }))

test('static methods preserve the zeroth input without assigning it a receiver role',
  run(`from builtins import staticmethod as independent
class Emitter:
    @independent
    def deliver(cb): cb()
    def send(self): self.deliver(a)
def run():
    Emitter.deliver(b)
    Emitter().deliver(c)
def a(): pass
def b(): pass
def c(): pass
`,({targets})=>{
    for (const call of ['self.deliver(a)','Emitter.deliver(b)','Emitter().deliver(c)'])
      assert.deepEqual(targets(call),[id('Emitter.deliver')],call)
    assert.deepEqual(targets('cb()'),[id('a'),id('b'),id('c')])
  }))
