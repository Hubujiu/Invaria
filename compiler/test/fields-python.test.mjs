import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/state.py'
async function scan(source,check) {
  await fixture({[file]:source},async (root,write)=>{
    const ask = (name,args={})=>bus.dispatch(name,args,{root})
    await ask('sync')
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const operations = facts.uncertainties.filter(u=>u.reason.code.startsWith('VALUE_'))
    assert(operations.every(u=>u.evidence.flow?.open && !u.evidence.candidateSetClosed))
    return check({ask,write,facts,operations})
  })
}

test('instance state is qualified by its declaration; methods and initializers are distinct',()=>scan(`
class Meter:
    def __init__(owner, path):
        owner.samples = []
        owner.current = None
        owner.sink = open(path, 'ab')
    def add(m, value):
        m.current = value
        m.samples.append(value)
        m.sink.write(value)
    def last(m):
        return m.samples[-1], m.current
    def emit(m, value):
        m.add(value)

class Other:
    def __init__(a):
        a.samples = {}
    def clear(a):
        a.samples.clear()
`,async ({facts,ask,operations})=>{
  assert.equal(facts.accesses.length,0)
  assert.equal(facts.symbols.filter(s=>s.slot).length,4)
  const to = id=>file+'#'+id
  const targets = name=>operations.filter(u=>u.enclosing===to(name)).map(u=>u.subject.targetSymbol)
  assert.deepEqual(targets('Meter.__init__'),[to('Meter.sink')])
  assert.deepEqual(targets('Meter.add'),['Meter.current','Meter.samples','Meter.sink'].map(to))
  assert.deepEqual(targets('Meter.last'),['Meter.samples','Meter.current'].map(to))
  assert.deepEqual(targets('Other.clear'),[to('Other.samples')])
  const result = await ask('effects',{start:'Meter.emit',view:'possible'})
  assert.equal(result.truth,'unknown')
  assert.deepEqual(result.items.map(e=>e.binding).sort(),targets('Meter.add').sort())
  assert(result.items.every(e=>e.kind==='write' && e.path.length===2))
  assert.equal((await ask('effects',{start:'Meter.emit'})).total,0)
  const trigger = operations.find(u=>u.reason.expression==='m.sink.write(value)')
  const {context} = (await ask('bindings context',{ids:[trigger.id]})).items[0]
  assert.deepEqual(context.symbols.find(s=>s.id===to('Meter.sink')).slot,{owner:'Meter',kind:'file',member:'sink'})
  assert(context.sources.some(s=>s.text.includes("open(path, 'ab')")))
}))

test('a map operation on a parameter is linked to observed values, never to an unrelated namesake',()=>scan(`
books = {}
mirror = {}
def update(store, name, value):
    store[name] = value
def fetch(store, name):
    return store[name]
def refresh():
    update(books, "n", 2)
    return fetch(mirror, "n")
def shadow(update):
    update(mirror, "n", 2)
`,async ({ask,write,operations})=>{
  const ids = operations.map(u=>u.evidence.flow.targets)
  assert.deepEqual(ids,[[file+'#books'],[file+'#mirror']])
  assert.deepEqual(operations.map(u=>u.subject.effectBound),['may-write','may-read'])
  const before = (await ask('effects',{start:'refresh',view:'possible'})).items
  assert.equal(before.length,2)
  assert(before.every(item=>item.path[0].provenance==='static' && item.path[1].provenance==='candidate'))
  write({[file]:`books = {}
mirror = {}
def update(store, name, value):
    store[name] = value
def refresh(): update(mirror, 'n', 3)
`})
  await ask('sync')
  const current = await ask('effects',{start:'refresh',view:'possible'})
  assert.deepEqual(current.items.map(e=>e.binding),[file+'#mirror'])
  await ask('sync',{full:true})
  assert.deepEqual((await ask('effects',{start:'refresh',view:'possible'})).items,current.items)
}))

test('shadowing, descriptors, annotations and similarly named protocols do not imply storage operations',()=>scan(`
class Adapter:
    def __init__(self, open, path, factory):
        self.maybe = factory()
        self.handler = open(path, 'w')
        self.book = {}
        self.wrapped = {}
        self.hint: int
    @property
    def wrapped(self): return 1
    def load(self, values):
        self.handler.write('x')
        self.maybe.update({})
        return [self.book for self in values]
    def other(self, value):
        self = value
        self.book['a'] = value
    @staticmethod
    def pretend(self):
        self.book.clear()
    def nested(self):
        return lambda self: self.book.clear()
`,({operations,facts})=>{
  assert.deepEqual(operations,[])
  assert(!facts.symbols.some(s=>s.slot && ['wrapped','hint'].includes(s.slot.member)))
  assert.equal(facts.symbols.find(s=>s.name==='Adapter.handler').slot.kind,'value')
  assert(facts.uncertainties.some(u=>u.reason.expression==='self.handler.write(\'x\')'))
}))

test('only handles from a proven open binding carry file effects',()=>scan(`
class Store:
    def __init__(s, path):
        s.stream = open(path, 'rb')
    def drain(s):
        s.stream.seek(0)
        return s.stream.read()
    def close(s):
        s.stream.close()
`,({operations})=>{
  assert.deepEqual(operations.map(u=>[u.reason.expression,u.subject.effectBound]),[['s.stream.read()','may-read']])
}))

test('single assignment aliases retain a nominal field but reassignment cannot select either store',()=>scan(`
class Buffer:
    def __init__(obj):
        obj.data = {}
        obj.queue = []
    def change(obj, item):
        state = obj.data
        copy = state
        copy['k'] = item
        seq = obj.queue
        seq.append(item)
    def replace(obj, alt):
        state = obj.data
        state = alt
        state['k'] = 2
`,({operations,facts})=>{
  assert.deepEqual(facts.accesses,[])
  const writes = operations.filter(u=>u.subject.effectBound==='may-write')
  assert.deepEqual(writes.filter(u=>u.evidence.flow.targets.length).map(u=>[u.reason.expression,u.evidence.flow.targets]),[
    ["copy['k']", [file+'#Buffer.data']],['seq.append(item)',[file+'#Buffer.queue']]])
}))

test('an unbound parameter write prevents a false proof of absence',()=>scan(`
def put(values, value):
    values[0] = value
`,async ({operations,ask})=>{
  assert.equal(operations.length,1)
  assert.deepEqual(operations[0].evidence.flow.targets,[])
  assert.equal(operations[0].subject.effectBound,'may-write')
  for (const view of ['confirmed','possible','frontiers']) {
    const result = await ask('effects',{start:'put',kind:'write',view})
    assert.equal(result.complete,false)
    assert.equal(result.staticTruth,'unknown')
    assert.equal(result.counts.frontiers,1)
    assert.equal(result.counts.confirmed,0)
  }
}))

test('constructing a lambda evaluates only its defaults, invoking it owns the body',()=>scan(`
data = {}
def live(): data.clear()
def eager(): return 1
def make(): return lambda x=eager(): live()
def run():
    cb = make()
    cb()
def direct(): (lambda: live())()
def shadow(): return lambda live: live()
def take(cb): cb()
def forward(): take(lambda: live())
`,async ({facts,ask})=>{
  const id = name=>file+'#'+name
  const calls = name=>facts.calls.filter(c=>c.from===id(name)).map(c=>c.to)
  assert.deepEqual(calls('make'),[id('eager')])
  assert.deepEqual(calls('make.<lambda>@1'),[id('live')])
  assert.deepEqual(calls('shadow.<lambda>@1'),[])
  assert.deepEqual(calls('run'),[id('make')])
  assert.deepEqual(calls('direct'),[id('direct.<lambda>@1')])
  assert.deepEqual(calls('forward'),[id('take')])
  assert.deepEqual(facts.references.filter(c=>c.from===id('forward')).map(c=>c.to),[id('forward.<lambda>@1')])
  for (const [start,view,total] of [['make','confirmed',0],['direct','confirmed',1],['run','confirmed',0],
      ['run','possible',1],['forward','possible',1]]) {
    const result = await ask('effects',{start,view,kind:'write'})
    assert.equal(result.total,total,start+' '+view)
  }
}))

test('creation evaluates only the outermost iterable of a lazy generator',()=>scan(`
def feed(): return range(2)
def next_items(): return range(3)
def record(n): return n
def stream(): return (record(x) for a in feed() for x in next_items())
def listed(): return [record(x) for x in feed()]
`,({facts})=>{
  const calls = name=>facts.calls.filter(c=>c.from===file+'#'+name).map(c=>c.to.split('#')[1]).sort()
  assert.deepEqual(calls('stream'),['feed'])
  assert.deepEqual(calls('stream.<generator>@1'),['next_items','record'])
  assert.deepEqual(calls('listed'),['feed','record'])
}))

test('a named expression in a comprehension, decorator, base or default prevents a stale lexical call',()=>scan(`
def first(): return 1
def second(): return 2
def a():
    [(first := second) for _ in (0,)]
    first()
def b():
    def nested(x=(first := second)): pass
    first()
def c():
    f = lambda x=(first := second): None
    first()
def d():
    @(first := second)
    def nested(): pass
    first()
def e():
    class Nested((first := object)): pass
    first()
def control():
    [first for first in []]
    first()
`,({facts})=>{
  assert.deepEqual(facts.calls.filter(e=>e.to===file+'#first').map(e=>e.from),[file+'#control'])
  for (const name of 'abcde') assert(facts.uncertainties.some(u=>u.enclosing===file+'#'+name && u.reason.expression==='first()'))
}))

test('source protocol matching requires both a declared state and the requested operation',()=>
  fixture({
    [file]:`from model import values, lookup
def apply():
    values.append('ok')
    lookup.get('ok')
    values.get('wrong')
    lookup.append('wrong')
`,'src/model.py':'values = []\nlookup = {}\n'},async root=>{
    const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root})
    await ask('sync')
    const {facts} = await ask('facts')
    assert.deepEqual(facts.accesses.map(e=>[e.method,e.kind]),[['append','write'],['get','read']])
    assert.deepEqual(facts.uncertainties.map(u=>[u.site.line,u.subject.effectBound]),[[5,'may-call'],[6,'may-call']])
  }))
