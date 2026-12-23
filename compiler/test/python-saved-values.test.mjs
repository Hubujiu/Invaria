import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const file='src/stages.py', caller='src/use.py'
const id=name=>file+'#'+name
const prelude=`red={}
blue={}
async def update():
    red[1]=1
    return True
async def replace():
    blue[1]=1
    return False
def rows():
    red[1]=2
    yield 1
async def events():
    blue[1]=2
    yield 2
`
const inspect=(program,verify,extra={})=>fixture({[file]:program,...extra},async(root,put)=>{
  const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root,actor:'human'}))
  async function scan(changes={}) {
    put(changes)
    const result=await ask('sync')
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {...result,facts}
  }
  const query=(start,view='possible')=>ask('effects',{start,kind:'write',view})
  const writes=async(start,view)=>(await query(start,view)).items.map(item=>item.binding).sort()
  await verify({...await scan(),ask,scan,writes,query})
})

test('an expression consuming a saved call can be nested inside its statement',()=>inspect(prelude+`
async def compare(flag):
    if flag:
        job=update()
        result=(await job) is True
async def argument(flag):
    if flag:
        job=update()
        bool(await job)
async def test(flag):
    if flag:
        job=update()
        if await job: return
async def copy(flag):
    earlier=update()
    if flag:
        unused=replace()
        alias: object=earlier
        return (await alias) or False
async def handler(flag):
    try:
        raise KeyError()
    except KeyError:
        job=update()
        answer=1 if await job else 0
async def match_case(flag):
    match flag:
        case True:
            first=second=update()
            return not await second
`,async({facts,writes})=>{
  for (const entry of ['compare','argument','test','copy','handler','match_case']) {
    const [consumer]=facts.uncertainties.filter(u=>u.enclosing===id(entry) && u.evidence.flow?.consumption==='await')
    assert.deepEqual(consumer.evidence.flow.targets,[id('update')])
    assert.equal(consumer.evidence.candidateSetClosed,false)
    assert.equal(consumer.evidence.flow.open,true)
    assert(consumer.evidence.flow.activation[0].line<consumer.site.line)
    assert.deepEqual(await writes(id(entry)),[id('red')])
    assert.deepEqual(await writes(id(entry),'confirmed'),[])
  }
  assert(!facts.calls.some(c=>c.to===id('update') || c.to===id('replace')))
}))

test('iterator consumers in a nested suite retain the precise saved producer and protocol',()=>inspect(prelude+`
def iterate(flag):
    if flag:
        it=rows()
        for value in it: pass
def advance(flag):
    if flag:
        it=rows()
        alias=it
        return next(alias)
def collect(flag):
    it=rows()
    if flag:
        alias=it
        return list(alias)
def comprehension(flag):
    if flag:
        it=rows()
        return [x for x in it]
def unpack(flag):
    if flag:
        it=rows()
        return [*it]
async def asynchronous(flag):
    if flag:
        it=events()
        async for value in it: pass
async def future(flag):
    if flag:
        it=events()
        request=anext(it)
        return await request
async def discard(flag):
    if flag:
        it=events()
        request=anext(it)
        other=update()
        return request
def unconsumed(flag):
    if flag:
        it=rows()
        return iter(it)
def hidden(flag):
    if flag:
        it=rows()
        return [v for it in [[]] for v in it]
def mismatch(flag):
    if flag:
        it=events()
        for v in it: pass
`,async({facts,writes})=>{
  for (const entry of ['iterate','advance','collect','comprehension','unpack','asynchronous','future']) {
    const async=['asynchronous','future'].includes(entry)
    const [consumer]=facts.uncertainties.filter(u=>u.enclosing===id(entry) && u.evidence.flow?.consumption)
    assert.deepEqual(consumer.evidence.flow.targets,[id((async?'events':'rows')+'.<generator>')])
    assert.equal(consumer.evidence.flow.consumption,async?'async':'sync')
    assert.deepEqual(await writes(id(entry)),[id(async?'blue':'red')])
    assert.deepEqual(await writes(id(entry),'confirmed'),[])
  }
  for (const entry of ['discard','unconsumed','hidden','mismatch']) assert.deepEqual(await writes(id(entry)),[],entry)
}))

test('an ambiguous resume remains open without borrowing an execution from a different suite',()=>inspect(prelude+`
async def other_arm(flag):
    if flag: job=update()
    else: job=replace()
    await job
async def nested(flag):
    if flag:
        job=update()
        if flag: await job
async def overwritten(flag):
    if flag:
        job=update()
        job=replace()
        return not await job
async def loop(flag):
    if flag:
        job=update()
        for job in [replace()]: pass
        await job
def ambiguous(flag):
    if flag:
        it=rows()
        it=events()
        for value in it: pass
def different_suite(flag):
    if flag:
        it=rows()
    else:
        return
    for value in it: pass
`,async({facts,writes,query})=>{
  for (const entry of ['other_arm','nested','overwritten','loop','ambiguous','different_suite']) {
    assert(!facts.uncertainties.some(u=>u.enclosing===id(entry) && u.evidence.flow?.consumption),entry)
    assert.equal((await query(id(entry))).complete,false,entry)
    assert.deepEqual(await writes(id(entry)),[],entry)
    assert.deepEqual(await writes(id(entry),'confirmed'),[],entry)
  }
}))

for (const suspend of ['async','generator']) {
  const async=suspend==='async'?'async ':''
  const invocation=`from stages import choose
${async}def entry(): ${async?'await ':''}choose('skip')`
  const program=`log={}
def append(): log[1]=True
def apply(cb): cb()
${async}def task():
    apply(append)
    ${async?'return True':'yield True'}
${async}def choose(mode):
    if mode=='take':
        job=task()
        ${async?'return (await job) or False':'for item in job: pass'}
`
  test('a new '+suspend+' consumer invalidates a downstream dismissal on branch rotation',()=>inspect(
    program,async({facts,ask,scan,writes,factsSha})=>{
      const entry=caller+'#entry'
      const cb=facts.uncertainties.find(u=>u.reason.expression==='cb()')
      assert.deepEqual(await writes(entry),[])
      await ask('uncertainty dismiss',{id:cb.id,rationale:'The initial input does not activate this callback.'})
      const edit=await scan({[caller]:invocation.replace('skip','take')})
      assert(edit.stale.includes(cb.id))
      assert.deepEqual(await writes(entry),[id('log')])
      assert.deepEqual(await writes(entry,'confirmed'),[])
      assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
      const restore=await scan({[caller]:invocation})
      assert.equal(restore.factsSha,factsSha)
      assert.equal((await ask('uncertainty inspect',{id:cb.id})).uncertainty.status,'stale')
      assert.deepEqual(await writes(entry),[])
    },{[caller]:invocation}))
}
