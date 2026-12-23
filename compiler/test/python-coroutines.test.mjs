import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {parse} from '../plugins/builtin/languages/python/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/app.py'
const id = name=>file+'#'+name
const inspect = (code,check,extra={})=>fixture({[file]:code,...extra},async (root,put)=>{
  const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  async function scan(full=false) {
    const {factsSha} = await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    const waits = facts.uncertainties.filter(u=>u.evidence.flow?.consumption==='await')
    assert(waits.every(u=>u.evidence.flow.open && !u.evidence.candidateSetClosed))
    const deferred = facts.references.filter(r=>r.context==='deferred')
    return {facts,factsSha,waits,deferred}
  }
  const writes = async (start,view='possible')=>(await run('effects',{start,view,kind:'write'})).items.map(e=>e.binding)
  await check(await scan(),{writes,put,scan})
})

test('a direct await points at its own call, stored values point at the await expression',async()=>{
  const files = {
    [file]:`from remote import work
async def send(): return work
slots = {'f':send, 'p':send()}
async def use(p, cb):
    await send()
    await work()
    task = send()
    await task
    await p
    await cb()
    await slots['f']()
    await slots['p']
    return await work()
async def stream():
    yield 1
`,
    'src/remote.py':'async def work(): pass'
  }
  const ir = (await parse({files,paths:Object.keys(files),roots:[]})).byFile[file]
  assert.deepEqual(ir.symbols.filter(s=>s.execution==='await').map(s=>s.name),['send','use'])
  const steps = ir.syntax.flow.filter(s=>s.from===id('use'))
  assert.deepEqual(steps.filter(s=>s.channel==='await').map(s=>[s.line,s.column,s.expression,!!s.direct]),[
    [5,11,'send()',true],[6,11,'work()',true],[8,5,'await task',false],[9,5,'await p',false],
    [12,5,"await slots['p']",false],[13,18,'work()',true]
  ])
  assert.deepEqual(steps.filter(s=>s.direct && !s.channel).map(s=>s.value),[
    {owner:id('use'),index:1,keyword:'cb',stable:true},{registry:id('slots'),key:'f'}])
  assert.deepEqual(steps.find(s=>s.kind==='result').value,{result:'src/remote.py#work',imported:true,awaited:true})
})

test('a coroutine can be created, discarded or forwarded without entering its body',()=>inspect(`
book = []
async def write():
    book.append(1)
def create(): return write()
async def forward(): return write()
async def immediate(): return await write()
async def later():
    task = write()
    return await task
def discard(): opaque(write())
def delayed():
    yield write()
def first(): return next(delayed())
`,async ({facts,waits,deferred},{writes})=>{
  const into = rows=>rows.filter(e=>e.to===id('write')).map(e=>e.from)
  assert.deepEqual(into(facts.calls),[id('immediate')])
  assert.deepEqual(into(deferred),['create','forward','later','discard','delayed.<generator>'].map(id))
  assert.deepEqual(facts.accesses.map(e=>e.from),[id('write')])
  assert.deepEqual(waits.map(u=>[u.enclosing,...u.evidence.flow.targets]),[[id('later'),id('write')]])
  for (const start of ['create','forward','discard','first','later'])
    assert.deepEqual(await writes(start,'confirmed'),[],start)
  for (const start of ['create','forward','discard','first'])
    assert.deepEqual(await writes(start),[],start)
  assert.deepEqual(await writes('immediate','confirmed'),[id('book')])
  assert.deepEqual(await writes('later'),[id('book')])
}))

test('a consumer can reach the coroutine through a parameter, a synchronous wrapper or a registry',()=>inspect(`
events = []
async def update(): events.append(1)
tasks = {'work':update()}
def prepare(): return update()
async def apply(task): await task
async def run(): await apply(prepare())
async def by_key(): await tasks['work']
async def constant(): await tasks['missing']
async def raw(fn): await fn
async def bare(): await raw(update)
async def rebound():
    task = update()
    task = other()
    await task
`,async ({facts,waits},{writes})=>{
  assert.deepEqual(waits.map(u=>[u.enclosing,...u.evidence.flow.targets]),[
    [id('apply'),id('update')],[id('by_key'),id('update')]])
  assert.deepEqual(waits[0].evidence.flow.steps.map(s=>s.kind),['argument','result'])
  assert(waits[1].evidence.flow.steps.some(s=>s.kind==='store' && s.selected))
  assert(!facts.calls.some(c=>c.to===id('update')))
  for (const name of ['run','by_key']) assert.deepEqual(await writes(name),[id('events')])
  for (const name of ['constant','bare','rebound','prepare']) assert.deepEqual(await writes(name),[])
}))

test('a returned callable becomes available only after awaiting its coroutine',()=>inspect(`
events = []
def record(): events.append(1)
async def provide(): return record
async def use():
    handler = await provide()
    handler()
def ignored():
    handler = provide()
    handler()
`,async ({facts},{writes})=>{
  const targets = name=>facts.uncertainties.filter(u=>u.enclosing===id(name) && u.reason.expression==='handler()')
    .flatMap(u=>u.evidence.flow?.targets ?? [])
  assert.deepEqual(targets('use'),[id('record')])
  assert.deepEqual(targets('ignored'),[])
  assert.deepEqual(await writes('use'),[id('events')])
  assert.deepEqual(await writes('ignored'),[])
}))

test('dynamic callback and method dispatch must distinguish scheduling from direct await',()=>inspect(`
from typing import overload
events = []
async def update(): events.append(1)
def schedule(callback): return callback()
async def execute(callback): return await callback()
def pass_on(): return schedule(update)
async def run(): return await execute(update)
class Buffer:
    def __init__(s): s.items = []
    @overload
    async def add(s, value: int): ...
    async def add(s, value): s.items.append(value)
    def create(s): return s.add(1)
    async def consume(s): await s.add(2)
@decorate
async def decorated(): events.append(2)
def keep(): return decorated()
async def open_dispatch(): await decorated()
`,async ({facts},{writes})=>{
  assert(!facts.calls.some(c=>[id('update'),id('Buffer.add@2'),id('decorated')].includes(c.to)))
  for (const name of ['pass_on','Buffer.create','keep']) assert.deepEqual(await writes(name),[],name)
  assert.deepEqual(await writes('run'),[id('events')])
  assert.deepEqual(await writes('Buffer.consume'),[id('Buffer.items')])
  assert.deepEqual(await writes('open_dispatch','confirmed'),[])
}))

test('an imported implementation changing between async and synchronous rebinds unchanged callers',()=>{
  const provider = 'src/service.py'
  const source = 'events = []\nasync def work(): events.append(1)\n'
  return inspect(`
from service import work as act
def create(): return act()
async def run(): await act()
def shadow(act): return act()
`,async ({facts,deferred},{writes,scan,put})=>{
    const calls = snapshot=>snapshot.calls.filter(c=>c.to===provider+'#work').map(c=>c.from)
    assert.deepEqual(calls(facts),[id('run')])
    assert.deepEqual(deferred.map(r=>r.from),[id('create')])
    assert.deepEqual(await writes('create','confirmed'),[])
    assert.deepEqual(await writes('run','confirmed'),[provider+'#events'])
    put({[provider]:source.replace('async ','')})
    const eager = await scan()
    assert.deepEqual(eager.deferred,[])
    assert.deepEqual(calls(eager.facts),[id('create'),id('run')])
    assert.deepEqual(await writes('create','confirmed'),[provider+'#events'])
    assert.deepEqual(await writes('shadow'),[])
    assert.equal(eager.factsSha,(await scan(true)).factsSha)
  },{[provider]:source})
})

test('one await consumes one layer and cannot authorize a nested call sharing its start position',()=>inspect(`
book = []
async def leaf(): book.append(1)
async def wrap(): return leaf()
async def once(): return await wrap()
async def twice(): return await (await wrap())
async def separate(): return await leaf()()
`,async ({facts,waits,deferred},{writes})=>{
  const callers = rows=>rows.filter(e=>e.to===id('leaf')).map(e=>e.from)
  assert.deepEqual(callers(facts.calls),[])
  assert.deepEqual(callers(deferred),[id('wrap'),id('separate')])
  assert.deepEqual(waits.map(u=>[u.enclosing,...u.evidence.flow.targets]),[[id('twice'),id('leaf')]])
  assert.deepEqual(await writes('once'),[])
  assert.deepEqual(await writes('separate'),[])
  assert.deepEqual(await writes('twice'),[id('book')])
}))

test('path derivation is not a source of awaitable or generator identities',()=>inspect(`
from os.path import join
async def probe(root, key):
    for part in join(root, key):
        pass
    await join(root, key)
async def coroutine(): return 'name'
async def labels(): yield 'label'
`,({facts,waits})=>{
  assert.deepEqual(waits,[])
  assert(!facts.uncertainties.some(u=>u.evidence.flow?.consumption))
  assert.deepEqual(facts.resources,[])
}))

test('await follows a coroutine through ordinary results, parameters and table entries, never a bare callback',()=>inspect(`
book = []
def record(): book.append(1)
async def supply(): return record
def middle(): return supply()
def raw(): return record
def pass_on(value): return value
tasks = {'work':supply(), 'callback':record}
def saved(): return tasks['work']
def wrong(): return tasks['callback']
async def valid(): (await middle())()
async def invalid(): (await raw())()
async def forwarded(): (await pass_on(supply()))()
async def lookup(): (await saved())()
async def mismatch(): (await wrong())()
`,async ({facts},{writes})=>{
  const actions = name=>facts.uncertainties.filter(u=>u.enclosing===id(name) && u.reason.expression?.endsWith(')()'))
    .flatMap(u=>u.evidence.flow?.targets ?? [])
  assert(!facts.calls.some(c=>c.to===id('record')))
  for (const name of ['valid','forwarded','lookup']) {
    assert.deepEqual(actions(name),[id('record')],name)
    assert.deepEqual(await writes(name),[id('book')],name)
  }
  for (const name of ['invalid','mismatch']) {
    assert.deepEqual(actions(name),[],name)
    assert.deepEqual(await writes(name),[],name)
  }
}))

test('an awaitable in a parameter or table can yield a callback, a function stored directly cannot',()=>inspect(`
book = []
def record(): book.append(1)
async def supply(): return record
tasks = {'work':supply(), 'callback':record}
async def pending(task): (await task)()
async def direct(): (await tasks['work'])()
async def via_parameter(): await pending(supply())
async def wrong(task): (await task)()
async def wrong_argument(): await wrong(record)
async def wrong_entry(): (await tasks['callback'])()
`,async ({facts},{writes})=>{
  const actions = name=>facts.uncertainties.filter(u=>u.enclosing===id(name) && u.reason.expression?.endsWith(')()'))
    .flatMap(u=>u.evidence.flow?.targets ?? [])
  assert.deepEqual(actions('pending'),[id('record')])
  assert.deepEqual(actions('direct'),[id('record')])
  assert.deepEqual(actions('wrong'),[])
  assert.deepEqual(actions('wrong_entry'),[])
  assert.deepEqual(await writes('direct'),[id('book')])
  assert.deepEqual(await writes('via_parameter'),[id('book')])
  assert.deepEqual(await writes('wrong_argument'),[])
  assert.deepEqual(await writes('wrong_entry'),[])
}))

test('a deferred call binds its arguments and does not affect a synchronous namesake',()=>inspect(`
book = []
other = []
def record(): book.append(1)
async def process(*, action): action()
def prepare(): return process(action=record)
async def start():
    pending = prepare()
    await pending
def local():
    def process(): other.append(1)
    process()
`,async ({facts,deferred},{writes})=>{
  assert.deepEqual(deferred.map(r=>[r.from,r.to]),[[id('prepare'),id('process')]])
  const action = facts.uncertainties.find(u=>u.reason.expression==='action()')
  assert.deepEqual(action.evidence.flow.targets,[id('record')])
  assert.equal(action.evidence.flow.steps[0].index,'action')
  assert.deepEqual(await writes('prepare'),[])
  assert.deepEqual(await writes('start'),[id('book')])
  assert.deepEqual(await writes('local','confirmed'),[id('other')])
}))
