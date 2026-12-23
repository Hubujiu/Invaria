import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/resources.py'
const id = name=>file+'#'+name
const body = name=>id(name+'.<generator>')
const inspect = (code,check,extra={})=>fixture({[file]:code,...extra},async(root,put)=>{
  const ask = (cmd,args={},actor='human')=>bus.dispatch(cmd,args,{root,actor})
  const scan = async(full=false)=>{
    const {factsSha,stale} = await ask('sync',{full})
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const uses = facts.uncertainties.filter(u=>u.evidence.flow?.consumption)
    assert(uses.every(u=>u.evidence.flow.open && !u.evidence.candidateSetClosed))
    assert(uses.filter(u=>u.evidence.flow.targets.length).every(u=>u.evidence.flow.declared))
    return {facts,factsSha,stale,uses}
  }
  const effects = (start,view='possible',kind='write')=>ask('effects',{start,view,kind})
  const writes = async(...args)=>(await effects(...args)).items.map(item=>item.binding)
  await check(await scan(),{ask,scan,put,effects,writes})
})
const rows = uses=>uses.map(u=>[u.enclosing,u.evidence.flow.consumption,...u.evidence.flow.targets])

test('creating a context, entering it, and binding the entered value have different semantics',()=>inspect(`
import contextlib as library
manage = library.contextmanager
events = []
@manage
def session():
    events.append(1)
    yield 42
def create(): return session()
def discard(): session()
def run():
    with session() as supplied:
        with supplied: pass
def saved():
    acquire = session
    value = acquire()
    with value: pass
def activate(context):
    with context: pass
def use(): activate(create())
def invalid():
    list(session())
    next(session())
    for x in session(): pass
    with iter(session()): pass
    with session: pass
async def mismatch():
    async with session(): pass
`,async({facts,uses},{writes,effects})=>{
  const target = body('session')
  assert.equal(facts.symbols.find(s=>s.id===target).execution,'enter')
  assert.deepEqual(rows(uses),['run','saved','activate'].map(n=>[id(n),'enter',target]))
  assert(!facts.calls.some(c=>c.to===target || c.to===id('session')))
  const site = facts.uncertainties.filter(u=>u.enclosing===id('run') && u.reason.expression==='session()')
  assert.equal(new Set(site.map(u=>u.id)).size,2)
  assert.deepEqual(site.find(u=>!u.evidence.flow?.consumption).evidence.flow.targets,[id('session')])
  assert.deepEqual(site.find(u=>u.reason.code==='CONTEXT_BODY').evidence.flow.targets,[target])
  for (const name of ['create','session','discard','invalid','mismatch']) assert.deepEqual(await writes(name),[],name)
  for (const name of ['run','saved','use']) {
    assert.deepEqual(await writes(name),[id('events')],name)
    assert.deepEqual(await writes(name,'confirmed'),[])
  }
  const later = (await effects('create','deferred')).items
  assert.deepEqual(later.map(e=>[e.binding,e.consumption]),[[id('events'),'enter']])
}))

test('async context entry and async iteration are independent protocols',()=>inspect(`
from contextlib import asynccontextmanager as acquire
events = []
@acquire
async def channel():
    events.append(1)
    yield 1
async def iterate():
    events.append(2)
    yield 2
async def enter():
    async with channel(): pass
async def advance():
    async for item in iterate(): pass
async def wrong():
    with channel(): pass
    async for item in channel(): pass
    await anext(channel())
    async with iterate(): pass
    await channel()
def ordinary(): yield 1
def not_context():
    with ordinary(): pass
`,async({uses,facts},{writes})=>{
  assert.deepEqual(rows(uses),[
    [id('enter'),'async-enter',body('channel')],[id('advance'),'async',body('iterate')]
  ])
  assert.equal(facts.symbols.find(s=>s.id===body('channel')).execution,'async-enter')
  for (const name of ['enter','advance']) assert.deepEqual(await writes(name),[id('events')])
  for (const name of ['wrong','not_context']) assert.deepEqual(await writes(name),[])
}))

test('a recognized context method retains its receiver and callback only along entered and consumed paths',()=>inspect(`
from contextlib import contextmanager as manage
from collections import OrderedDict as build
import os
events = []
def note(): events.append(1)
class Files:
    def __init__(self, path):
        self.path = path
    @manage
    def stream(self, callback):
        callback()
        if os.path.isfile(self.path):
            yield open(self.path)
    def rows(self):
        with self.stream(note) as stream:
            yield ('count', 1)
    def materialize(self):
        pairs = self.rows()
        return build(pairs)
    def create(self): return self.stream(note)
`,async({uses,facts},{writes,effects})=>{
  assert.deepEqual(rows(uses),[
    [body('Files.rows'),'enter',body('Files.stream')],[id('Files.materialize'),'sync',body('Files.rows')]
  ])
  const callback = facts.uncertainties.find(u=>u.reason.expression==='callback()')
  assert.deepEqual(callback.evidence.flow.targets,[id('note')])
  assert(callback.evidence.flow.steps.every(step=>step.declared && step.index===1))
  assert.deepEqual(await writes('Files.create'),[])
  assert.deepEqual(await writes('Files.rows'),[])
  assert.deepEqual(await writes('Files.materialize'),[id('events')])
  const result = await effects('Files.materialize','possible','read')
  const hit = result.items.find(x=>x.binding===id('Files.path::file'))
  assert.deepEqual(hit.path.map(s=>s.consumption),['sync','enter',undefined])
  assert(hit.path.every(step=>step.provenance==='candidate'))
  assert.equal((await effects('Files.materialize','confirmed','read')).total,0)
}))

test('only a resolved OrderedDict constructor consumes its own positional input',()=>inspect(`
import collections as lib
from collections import OrderedDict as make
from external import OrderedDict as foreign
def records(): yield ('a', 1)
def direct(): return lib.OrderedDict(records())
def alias():
    factory = make
    return factory(records())
def unknown(make, lib):
    make(records())
    lib.OrderedDict(records())
    foreign(records())
def invalid():
    make(records(), records())
    make(values=records())
    make(*records_list)
def replaced():
    make = callback
    make(records())
def patched():
    lib.OrderedDict = custom
    lib.OrderedDict(records())
    make(records())
`,({uses})=>{
  assert.deepEqual(rows(uses),['direct','alias'].map(n=>[id(n),'sync',body('records')]))
}))

const methods = `from contextlib import contextmanager, asynccontextmanager
events = []
class Door:
    @contextmanager
    def open(self):
        events.append(1)
        yield 1
    @asynccontextmanager
    async def admit(self):
        events.append(2)
        yield 2
    def rows(self):
        events.append(3)
        yield 3
    def run(self):
        with self.open(): pass
    async def wait(self):
        async with self.admit(): pass
    def pull(self):
        list(self.rows())
`

test('reviewing entry cannot approve the factory or consume a generator of another kind',()=>inspect(methods,
  async({uses,facts},{ask,writes})=>{
    assert.deepEqual(rows(uses),[
      [id('Door.run'),'enter',body('Door.open')],
      [id('Door.wait'),'async-enter',body('Door.admit')],
      [id('Door.pull'),'sync',body('Door.rows')]
    ])
    const rationale = 'Test matching operations in an isolated fixture.'
    for (const u of uses) {
      const [target] = u.evidence.flow.targets
      const factory = facts.uncertainties.find(p=>p.enclosing===u.enclosing && !p.evidence.flow?.consumption &&
        p.evidence.flow?.targets.includes(target.split('.<generator>')[0]))
      assert(factory)
      for (const other of uses.filter(p=>p!==u)) {
        await assert.rejects(ask('uncertainty resolve',{id:u.id,to:other.evidence.flow.targets[0],rationale}),
          {code:'INVALID_RESOLUTION'})
      }
      await assert.rejects(ask('uncertainty resolve',{id:factory.id,to:target,rationale}),{code:'INVALID_RESOLUTION'})
      await assert.rejects(ask('uncertainty resolve',{id:u.id,to:target,rationale},'ai'),{code:'HUMAN_REQUIRED'})
      assert.deepEqual(await writes(u.enclosing,'confirmed'),[])
      await ask('uncertainty resolve',{id:u.id,to:target,rationale})
      assert.deepEqual(await writes(u.enclosing,'confirmed'),[id('events')])
    }
  }))

test('replacing each method in another module independently expires its consumer, including after restore',
  ()=>inspect(methods,async({uses},{ask,scan,put,writes})=>{
    const patch = 'src/patch.py'
    for (const u of uses) {
      const [target] = u.evidence.flow.targets
      const name = target.split('#')[1].split('.<generator>')[0]
      await ask('uncertainty resolve',{id:u.id,to:target,rationale:'Check an isolated source-bound dispatch.'})
      assert.deepEqual(await writes(u.enclosing,'confirmed'),[id('events')])
      put({[patch]:`from resources import Door as Alias\n${name.replace('Door.','Alias.')} = replacement\n`})
      const changed = await scan()
      assert(changed.stale.includes(u.id),name)
      const flow = changed.uses.find(p=>p.id===u.id).evidence.flow
      assert.deepEqual(flow.targets,[])
      assert(flow.steps.some(s=>s.kind==='replace' && s.file===patch))
      for (const other of uses.filter(p=>p!==u))
        assert.deepEqual(changed.uses.find(p=>p.id===other.id).evidence.flow.targets,other.evidence.flow.targets)
      assert.deepEqual(await writes(u.enclosing),[])
      assert.equal(changed.factsSha,(await scan(true)).factsSha)
      put({[patch]:null})
      assert.equal((await scan()).factsSha,(await scan(true)).factsSha)
      assert.deepEqual(await writes(u.enclosing,'confirmed'),[])
      assert.deepEqual(await writes(u.enclosing),[id('events')])
    }
  }))

test('a same-file replacement removes both receiver-based routes without making a generator eager',
  ()=>inspect(methods+`Door.open = replacement
setattr(Door, "rows", replacement)
del Door.admit
`,async({uses,facts},{writes})=>{
    assert.deepEqual(uses,[])
    for (const name of ['run','wait','pull']) assert.deepEqual(await writes('Door.'+name),[])
    for (const [name,execution] of [['open','enter'],['admit','async-enter'],['rows','sync']]) {
      assert.equal(facts.symbols.find(s=>s.id===body('Door.'+name)).execution,execution)
      assert.deepEqual(await writes('Door.'+name),[])
    }
  }))

test('local names, replacement, unknown wrappers and a mismatched generator do not establish context entry',
  ()=>inspect(`from contextlib import contextmanager as real, asynccontextmanager as async_real
from external import contextmanager as fake
events = []
def contextmanager(f): return f
@contextmanager
def local(): yield
@fake
def external(): yield
@real()
def applied(): yield
@wrapper
@real
def wrapped(): yield
@real
@wrapper
def opaque(): yield
@async_real
def inverted(): yield
@real
async def backwards(): yield
@real
def nested():
    def unrelated(): yield
    return unrelated()
@real
def replaced(): yield
replaced = fake
def run():
    with local(), external(), applied(), wrapped(), opaque(), inverted(), nested(), replaced(): pass
    list(opaque())
async def wrong():
    async with backwards(): pass
def mock(real):
    @real
    def context(): yield
    with context(): pass
class Service:
    @fake
    def acquire(self):
        self.record()
        yield
    def record(self): events.append(1)
    def run(self):
        with self.acquire(): pass
`,({uses,facts})=>{
    assert.deepEqual(uses,[])
    assert(!facts.symbols.some(s=>s.execution==='enter' || s.execution==='async-enter'))
    assert(!facts.uncertainties.some(u=>u.evidence.flow?.targets?.includes(id('Service.record'))))
    assert(facts.uncertainties.some(u=>u.reason.expression==='self.acquire()'))
  }))

test('rebindings and member mutations revoke imported decorator and constructor aliases',()=>inspect(`
import contextlib as lib
import collections as tables
from contextlib import contextmanager as start
from collections import OrderedDict as collect
alias = lib
book = tables
@start
def context(): yield
@lib.contextmanager
def other(): yield
def rows(): yield ('x', 1)
def run():
    with context(), other(): pass
    collect(rows())
    tables.OrderedDict(rows())
setattr(alias, 'contextmanager', custom)
book.OrderedDict = custom
`,({uses,facts})=>{
  assert.deepEqual(uses,[])
  assert(!facts.symbols.some(s=>s.execution==='enter'))
}))

test('adding local modules shadows both standard library imports incrementally',()=>inspect(`
from contextlib import contextmanager as acquire
from collections import OrderedDict as table
@acquire
def resource(): yield
def entries(): yield ('a',1)
def run():
    with resource(): pass
    table(entries())
`,async({uses,factsSha},{put,scan})=>{
  assert.deepEqual(rows(uses),[[id('run'),'enter',body('resource')],[id('run'),'sync',body('entries')]])
  put({'src/contextlib.py':'def contextmanager(f): return f\n','src/collections.py':'class OrderedDict: pass\n'})
  const local = await scan()
  assert.deepEqual(local.uses,[])
  assert.equal(local.factsSha,(await scan(true)).factsSha)
  put({'src/contextlib.py':null,'src/collections.py':null})
  assert.equal((await scan()).factsSha,factsSha)
}))

test('many possible entered bodies remain open and disclose truncation',()=>inspect(`
from contextlib import contextmanager
def use(value):
    with value: pass
${Array.from({length:65},(_,i)=>`@contextmanager
def make${i}(): yield ${i}
use(make${i}())`).join('\n')}
`,({uses})=>{
  assert.equal(uses.length,1)
  const flow = uses[0].evidence.flow
  assert.equal(flow.consumption,'enter')
  assert.equal(flow.truncated,true)
  assert.equal(flow.targets.length,64)
}))

const forwarded = `from contextlib import contextmanager
events = []
registry = {}
def external(value):
    with value: pass
class Door:
    @contextmanager
    def open(self):
        events.append(1)
        yield
    def wrap(self): return self.open()
    def via_return(self):
        with self.wrap(): pass
    def read(self, value):
        with value: pass
    def route(self):
        self.read(self.open())
        external(self.open())
        registry['current'] = self.open()
        def inner(value=self.open()):
            with value: pass
        inner()
def recover():
    with registry['current']: pass
`

test('replacement follows a producer through returns, stores, defaults and both kinds of argument binding',
  ()=>inspect(forwarded,async({uses,factsSha},{put,scan,ask,writes})=>{
    const names = ['external','Door.via_return','Door.read','Door.route.inner','recover']
    const producer = body('Door.open')
    assert.deepEqual(rows(uses),names.map(n=>[id(n),'enter',producer]))
    const patch = 'src/patch.py'
    for (const u of uses) await ask('uncertainty resolve',
      {id:u.id,to:producer,rationale:'Exercise the independent transfer routes.'})
    put({[patch]:'from resources import Door\nDoor.open = replacement\n'})
    const changed = await scan()
    assert.equal(changed.factsSha,(await scan(true)).factsSha)
    assert.deepEqual(new Set(changed.stale),new Set(uses.map(u=>u.id)))
    assert(!changed.facts.deferredResults.some(row=>row.from===id('Door.wrap')))
    for (const u of uses) {
      const blocked = changed.uses.find(item=>item.id===u.id).evidence.flow
      assert.deepEqual(blocked.targets,[])
      assert(blocked.steps.some(s=>s.kind==='replace' && s.file===patch))
      assert.deepEqual(await writes(u.enclosing),[])
    }
    assert.deepEqual(await writes('Door.wrap','deferred'),[])
    put({[patch]:'from resources import Door\nDoor.read = replacement\n'})
    const destination = await scan()
    assert.deepEqual(rows(destination.uses),names.map(n=>[id(n),'enter',...(n==='Door.read'?[]:[producer])]))
    assert.equal(destination.factsSha,(await scan(true)).factsSha)
    put({[patch]:null})
    assert.equal((await scan()).factsSha,factsSha)
    for (const u of uses) assert.deepEqual(await writes(u.enclosing,'confirmed'),[])
    put({[file]:forwarded+'Door.open = replacement\n'})
    const local = await scan()
    assert.deepEqual(local.uses,[])
    assert(!local.facts.deferredResults.some(row=>row.from===id('Door.wrap')))
    assert.equal(local.factsSha,(await scan(true)).factsSha)
  }))

test('decorators run before later imports in their class while function bodies can use later module imports',
  ()=>inspect(`from elsewhere import manager
class Shadow:
    @manager
    def early(self): yield
    from contextlib import contextmanager as manager
    @manager
    def late(self): yield
    def run(self):
        with self.early(): pass
        with self.late(): pass
def items(): yield ('k', 1)
def collect(): return build(items())
from collections import OrderedDict as build
def invalid():
    @manage
    def early(): yield
    from contextlib import contextmanager as manage
    with early(): pass
    build(items())
    from collections import OrderedDict as build
`,({uses})=>{
    assert.deepEqual(rows(uses),[
      [id('Shadow.run'),'enter',body('Shadow.late')],[id('collect'),'sync',body('items')]
    ])
  }))

const pathSource = `class Files:
    def __init__(self, path):
        self.path = path
    def choose(self): return self.path
    def read(self):
        with open(self.choose()) as stream: pass
`

test('replacing the provider of a path keeps the open operation with an unknown resource',
  ()=>inspect(pathSource,async({facts,factsSha},{put,scan,writes})=>{
    const frontier = snapshot=>snapshot.uncertainties.find(u=>
      u.enclosing===id('Files.read') && u.evidence.flow?.resourceKind==='file')
    const original = frontier(facts)
    assert.deepEqual(original.evidence.flow.targets,[id('Files.path::file')])
    const patch = 'src/patch.py'
    put({[patch]:'from resources import Files\nFiles.choose = replacement\n'})
    const changed = await scan()
    const flow = frontier(changed.facts).evidence.flow
    assert(flow.steps.some(s=>s.kind==='replace' && s.file===patch))
    assert.deepEqual(flow.targets,[])
    assert.deepEqual(await writes('Files.read','possible','read'),[])
    assert.equal(changed.factsSha,(await scan(true)).factsSha)
    put({[patch]:null})
    assert.equal((await scan()).factsSha,factsSha)
    put({[file]:pathSource+'Files.choose = replacement\n'})
    const local = await scan()
    assert.deepEqual(frontier(local.facts).evidence.flow.targets,[])
    assert.equal(local.factsSha,(await scan(true)).factsSha)
  }))
