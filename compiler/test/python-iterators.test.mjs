import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/use.py'
const id = name=>file+'#'+name
const body = name=>id(name+'.<generator>')
const inspect = (code,check,extra={})=>fixture({[file]:code,...extra},async (root,put)=>{
  const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  async function scan(full=false) {
    const {factsSha} = await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    const consumers = facts.uncertainties.filter(u=>u.evidence.flow?.consumption)
    for (const row of consumers) {
      assert.equal(row.subject.kind,'call')
      assert.equal(row.evidence.candidateSetClosed,false)
      assert(row.evidence.flow.open && row.evidence.flow.declared)
      assert(row.evidence.flow.steps.some(s=>s.channel==='iterator' && s.selected))
    }
    return {facts,factsSha,consumers}
  }
  const writes = async (start,view='possible')=>(await run('effects',{start,view,kind:'write'})).items.map(e=>e.binding)
  await check(await scan(),{run,writes,put,scan})
})
const entries = consumers=>consumers.map(u=>[u.enclosing,...u.evidence.flow.targets])

test('the named producer owns the signature and defaults, only iteration reaches its body',()=>inspect(`
log = []
def allocate(): return 1
def record(value): log.append(value)
def generate(value=allocate()):
    record(value)
    yield value
    return record
def create(): return generate()
def pass_on(): return opaque(generate())
def make_iterator(): return iter(generate())
def make_enumeration(): return enumerate(generate())
def no_returned_callback(): generate()()
def collect(): return list(generate())
def advance(): return next(iter(generate()))
`,async ({facts,consumers},{writes})=>{
  const generator = body('generate')
  assert.equal(facts.symbols.find(s=>s.id===generator).inlineIn,id('generate'))
  assert(!facts.calls.some(c=>c.to===generator || c.from===id('generate')))
  assert.deepEqual(facts.calls.filter(c=>c.to===id('allocate')).map(c=>c.from),[id('<module>')])
  assert.deepEqual(facts.calls.filter(c=>c.to===id('record')).map(c=>c.from),[generator])
  assert.deepEqual(entries(consumers),[[id('collect'),generator],[id('advance'),generator]])
  for (const name of ['generate','create','pass_on','make_iterator','make_enumeration','no_returned_callback'])
    assert.deepEqual(await writes(name),[],name)
  for (const name of ['collect','advance']) {
    assert.deepEqual(await writes(name),[id('log')])
    assert.deepEqual(await writes(name,'confirmed'),[])
  }
}))

test('argument forwarding and yield from preserve the producer parameter inside the deferred body',()=>inspect(`
log = []
def record(): log.append(1)
def values(cb):
    cb()
    yield 1
def relay(callback):
    yield from values(callback)
def wrap(fn): return relay(fn)
def drain(items):
    for item in items: pass
def start(): drain(wrap(record))
def uncalled(): return wrap(record)
def bare_only(fn):
    for item in fn: pass
def bare(): bare_only(values)
`,async ({facts,consumers},{writes})=>{
  assert.deepEqual(entries(consumers),[[body('relay'),body('values')],[id('drain'),body('relay')]])
  const flow = facts.uncertainties.find(u=>u.reason.expression==='cb()').evidence.flow
  assert.deepEqual(flow.targets,[id('record')])
  assert(flow.steps.some(s=>s.from===body('relay') && s.to===id('values') && s.index===0))
  assert(consumers[1].evidence.flow.steps.some(s=>s.kind==='result' && s.from===id('wrap')))
  assert.deepEqual(await writes('start'),[id('log')])
  for (const name of ['uncalled','bare']) assert.deepEqual(await writes(name),[])
}))

test('async generators need async iteration or an awaited advance',()=>inspect(`
from builtins import anext as advance
audit = []
async def rows():
    audit.append(1)
    yield 1
def sync():
    audit.append(2)
    yield 2
async def prepare(): return advance(rows())
async def apply():
    item = advance(rows())
    await item
async def collect():
    async for item in rows(): pass
async def explicit():
    await rows().__anext__()
async def mismatched():
    next(rows())
    async for item in sync(): pass
    for item in rows(): pass
    await advance(sync())
async def plain(): return 1
`,async ({facts,consumers},{writes})=>{
  assert.deepEqual(entries(consumers),['apply','collect','explicit'].map(name=>[id(name),body('rows')]))
  assert(consumers.every(u=>u.evidence.flow.consumption==='async'))
  assert(!facts.symbols.some(s=>s.id===body('plain')))
  for (const name of ['prepare','mismatched']) assert.deepEqual(await writes(name),[])
  assert.deepEqual(await writes('collect'),[id('audit')])
}))

test('a generator method and its local iteration protocol remain separate from direct calls',()=>inspect(`
from typing import overload
class Rack:
    def __init__(r): r.items = []
    @overload
    def rows(r, key: int): ...
    @overload
    def rows(r, key: str): ...
    def rows(r, key):
        r.items.append(key)
        yield key
    def __iter__(r):
        yield from r.rows(1)
    def iterate(r): return list(r)
    def create(r): return r.rows('key')
    def pull(r): return next(r.rows(2))
def local():
    rack = Rack()
    return list(rack.rows(3))
def changed():
    rack = Rack()
    alias = rack
    alias.rows = replacement
    return list(rack.rows(3))
`,async ({facts,consumers},{writes})=>{
  const rows = body('Rack.rows@3'), iterator = body('Rack.__iter__')
  assert.deepEqual(entries(consumers),[[iterator,rows],[id('Rack.iterate'),iterator],[id('Rack.pull'),rows],[id('local'),rows]])
  assert.deepEqual(facts.accesses,[])
  assert(!facts.calls.some(c=>c.to===iterator || c.to===rows))
  assert.deepEqual(await writes('Rack.create'),[])
  for (const name of ['Rack.iterate','Rack.pull','local'])
    assert.deepEqual(await writes(name),[id('Rack.items')])
}))

test('lexically nested yields do not turn ordinary code into a generator or bypass decorators',()=>inspect(`
events = []
def normal():
    def nested():
        yield 1
    events.append(1)
    return nested()
def via_lambda():
    return lambda: (yield 1)
def via_class():
    class Worker:
        def values(self): yield 1
    events.append(2)
def via_expression():
    return (n for n in normal())
@replace
def decorated():
    events.append(3)
    yield 3
def eager(): return list(normal())
def opaque(): return list(decorated())
`,async ({facts,consumers},{writes})=>{
  for (const name of ['normal','via_lambda','via_class','via_expression'])
    assert(!facts.symbols.some(s=>s.id===body(name)),name)
  assert.deepEqual(await writes('normal','confirmed'),[id('events')])
  assert.deepEqual(await writes('via_class','confirmed'),[id('events')])
  assert.deepEqual(await writes('opaque'),[])
  assert(!facts.calls.some(c=>c.to===id('decorated')))
  assert.deepEqual(entries(consumers),[
    [id('via_expression.<generator>@1'),body('normal.nested')],[id('eager'),body('normal.nested')]])
}))

test('membership, unpacking, spreads and eager comprehensions consume, shadowed builtins do not',()=>inspect(`
from builtins import tuple as gather
def numbers(): yield 1
def contains(): return 1 in numbers()
def unpack():
    value, = numbers()
def expand(): return [*numbers()]
def items(): return [n for n in numbers()]
def alias(): return gather(numbers())
def compare(): return min(numbers(), numbers())
def override(list, next):
    list(numbers())
    next(numbers())
def just_iter(): return iter(numbers())
`,({consumers})=>{
  assert.deepEqual(entries(consumers),['contains','unpack','expand','items','alias'].map(name=>[id(name),body('numbers')]))
}))

test('changing an imported generator to an ordinary function removes consumption evidence incrementally',()=>{
  const provider = 'src/producer.py'
  const code = 'events = []\ndef gather():\n    events.append(1)\n    yield 1\n'
  return inspect(`
from producer import gather
def create(): return gather()
def collect(): return list(gather())
`,async ({consumers},{scan,put,writes})=>{
    assert.deepEqual(entries(consumers),[[id('collect'),provider+'#gather.<generator>']])
    assert.deepEqual(await writes('create'),[])
    assert.deepEqual(await writes('collect'),[provider+'#events'])
    put({[provider]:code.replace('append(1)','append(2)')})
    const changed = await scan()
    assert.notEqual(changed.consumers[0].evidence.flow.digest,consumers[0].evidence.flow.digest)
    put({[provider]:code.replace('yield 1','return [1]')})
    const ordinary = await scan()
    assert.deepEqual(ordinary.consumers,[])
    assert.deepEqual(await writes('create','confirmed'),[provider+'#events'])
    assert.equal(ordinary.factsSha,(await scan(true)).factsSha)
  },{[provider]:code})
})

test('a callback passed to a local generator method belongs to the deferred body',()=>inspect(`
events = []
def record(): events.append(1)
class Local:
    def apply(receiver, action):
        action()
        yield 1
def hold():
    obj = Local()
    return obj.apply(record)
def consume():
    obj = Local()
    return next(obj.apply(record))
`,async ({facts,consumers},{writes})=>{
  assert.deepEqual(entries(consumers),[[id('consume'),body('Local.apply')]])
  const invocation = facts.uncertainties.find(u=>u.reason.expression==='action()')
  assert.equal(invocation.enclosing,body('Local.apply'))
  assert.deepEqual(invocation.evidence.flow.targets,[id('record')])
  assert(invocation.evidence.flow.steps.every(s=>s.index===1 && s.declared))
  assert.deepEqual(await writes('hold'),[])
  assert.deepEqual(await writes('consume'),[id('events')])
}))
