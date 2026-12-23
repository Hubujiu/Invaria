import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const jobs = 'src/jobs.py', main = 'src/main.py'
const id = name=>jobs+'#'+name
const check = (files,verify)=>()=>fixture(files,async(root,put)=>{
  const ask = (op,args={})=>bus.dispatch(op,args,{root,actor:'human'})
  const scan = async (changes={},full=false)=>{
    put(changes)
    const sync = await ask('sync',{full})
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {...sync,facts}
  }
  const status = async id=>(await ask('uncertainty inspect',{id})).uncertainty.status
  const writes = async (start,view='possible')=>(await ask('effects',{start,view,kind:'write'})).items.map(r=>r.binding).sort()
  await verify({...await scan(),scan,status,ask,writes})
})
const rationale = 'Review the callback under the current branch inputs.'
const log = `log={}
def save(): log[0]=1`

for (const [action,gate] of [
  ['dismiss',"if mode=='run': await saved"],
  ['resolve',"if mode=='skip': return\n        await saved"]
]) {
  const program = `${log}
class C:
    def step(self,cb): cb()
    async def work(self): self.step(save)
    async def entry(self): await self.choose('skip')
    async def choose(self,mode):
        saved=self.work()
        ${gate}
`
  test('a branch around await invalidates a downstream '+action+' even when creation is unconditional',
    check({[jobs]:program},async({facts,scan,ask,status,writes})=>{
      const cb = facts.uncertainties.find(u=>u.reason.expression==='cb()')
      const consumer = facts.uncertainties.find(u=>u.reason.expression==='await saved')
      assert.equal(consumer.evidence.flow.activation[0].line,8)
      assert(consumer.site.line>8)
      assert(!facts.calls.some(c=>c.to===id('C.work')))
      assert.deepEqual(await writes(id('C.entry')),[])
      await ask('uncertainty '+action,{id:cb.id,rationale,...(action==='resolve' && {to:id('save')})})
      assert.deepEqual(await writes(id('C.step'),'confirmed'),action==='resolve' ? [id('log')] : [])
      assert.deepEqual((await scan({[jobs]:'\n'+program})).stale,[])
      const next = await scan({[jobs]:program.replace("choose('skip')","choose('run')")})
      assert(next.stale.includes(cb.id))
      assert.equal(await status(cb.id),'stale')
      assert.deepEqual(await writes(id('C.entry')),[id('log')])
      assert.deepEqual(await writes(id('C.entry'),'confirmed'),[])
      assert.deepEqual(await writes(id('C.step'),'confirmed'),[])
      assert.equal(next.factsSha,(await scan({},true)).factsSha)
      await scan({[jobs]:program})
      assert.equal(await status(cb.id),'stale')
      assert.deepEqual(await writes(id('C.entry')),[])
    }))
}

const entry = `from jobs import choose
async def entry(): await choose('skip')`
for (const guarded of [true,false]) {
  const service = `${log}
def step(cb): cb()
async def work(): step(save)
async def choose(mode):
    saved=work()
    ${guarded ? "if mode=='run': await saved" : "if mode=='run': pass\n    await saved"}
`
  test('a caller in another file changes the downstream review only for a guarded consumption / '+guarded,
    check({[jobs]:service,[main]:entry},async({facts,ask,scan,status,writes})=>{
      const cb = facts.uncertainties.find(u=>u.reason.expression==='cb()')
      const start = main+'#entry'
      assert.deepEqual(await writes(start),guarded ? [] : [id('log')])
      await ask('uncertainty dismiss',{id:cb.id,rationale})
      assert.deepEqual(await writes(start),[])
      const next = await scan({[main]:entry.replace('skip','run')})
      assert.equal(next.stale.includes(cb.id),guarded)
      assert.equal(await status(cb.id),guarded ? 'stale' : 'dismissed')
      assert.deepEqual(await writes(start),guarded ? [id('log')] : [])
      assert.equal(next.factsSha,(await scan({},true)).factsSha)
    }))
}

for (const lang of ['js','ts','py']) {
  const source = lang==='py' ? `${log}
def step(cb): cb()
def run():
    step(save)
    yield 1
def choose(mode):
    it=run()
    if mode=='run': next(it)
def entry(): choose('skip')
` : `const log=new Map()
function save(){log.clear()}
function step(cb){cb()}
function* run(){step(save);yield 1}
function choose(mode){
    const it=run()
    if(mode==='run') it.next()
}
function entry(){choose('skip')}
`
  const file = 'src/iterator.'+lang, start = file+'#entry'
  test(lang+' an iterator created before the branch can activate a previously dismissed callback',
    check({[file]:source},async({facts,scan,ask,writes,status})=>{
      const cb = facts.uncertainties.find(u=>u.reason.expression==='cb()')
      assert.deepEqual(await writes(start),[])
      await ask('uncertainty dismiss',{id:cb.id,rationale})
      const next = await scan({[file]:source.replace('skip','run')})
      assert(next.stale.includes(cb.id))
      assert.equal(await status(cb.id),'stale')
      assert.deepEqual(await writes(start),[file+'#log'])
      assert.deepEqual(await writes(start,'confirmed'),[])
      assert.equal(next.factsSha,(await scan({},true)).factsSha)
    }))
}

const callbacks = `red={}
blue={}
def first(): red[1]=1
def second(): blue[1]=1
class C:
    async def work(self,cb): cb()
`
const suite = callbacks+`    async def choose(self,mode):
        if mode=='run':
            unused=self.work(second)
            future=self.work(first)
            copy=future
            return await copy
        else:
            other: object=self.work(second)
            value=await other
    async def run(self): await self.choose('run')
    async def skip(self): await self.choose('skip')
`

test('a nested suite can resume a single assignment or copy with a precise creation site',
  check({[jobs]:suite},async({facts,writes,ask,scan,status})=>{
    const resumed = facts.uncertainties.filter(u=>u.enclosing===id('C.choose') && u.evidence.flow?.consumption)
    assert.deepEqual(resumed.map(u=>[u.reason.expression,u.evidence.flow.activation[0].line]),
      [['await copy',10],['await other',14]])
    for(const [name,color] of [['run','red'],['skip','blue']]) {
      assert.deepEqual(await writes(id('C.'+name)),[id(color)])
      assert.deepEqual(await writes(id('C.'+name),'confirmed'),[])
    }
    await ask('uncertainty resolve',{id:resumed[0].id,to:id('C.work'),rationale})
    await ask('uncertainty dismiss',{id:resumed[1].id,rationale})
    assert.deepEqual(await writes(id('C.run')),[id('red')])
    assert.deepEqual(await writes(id('C.skip')),[])
    const patch = 'src/patch.py'
    const change = await scan({[patch]:'from jobs import C\nC.work=replacement\n'})
    for (const u of resumed) assert(change.stale.includes(u.id))
    assert.deepEqual(await writes(id('C.run')),[])
    assert.equal(change.factsSha,(await scan({},true)).factsSha)
    await scan({[patch]:null})
    for (const u of resumed) assert.equal(await status(u.id),'stale')
    assert.deepEqual(await writes(id('C.skip')),[id('blue')])
  }))

test('reassigned names, nested scopes and uses outside an arm cannot borrow a saved call',
  check({[jobs]:callbacks+`    async def outside(self,cond):
        if cond: job=self.work(first)
        await job
    async def nested(self,cond):
        if cond:
            job=self.work(second)
            if cond: await job
    async def reassigned(self,cond):
        if cond:
            job=self.work(first)
            job=self.work(second)
            await job
    async def alias(self,cond):
        if cond:
            job=self.work(first)
            another=job
            another=self.work(second)
            await another
    async def deleted(self,cond):
        if cond:
            job=self.work(first)
            del job
            await job
    async def hidden(self,cond):
        if cond:
            job=self.work(first)
            async def later():
                await job
    async def cloned(self,cond):
        if cond: job=self.work(first)
        else: job=self.work(second)
        await job
`},async({facts,writes})=>{
    assert(!facts.uncertainties.some(u=>u.evidence.flow?.consumption))
    for (const name of ['outside','nested','reassigned','alias','deleted','hidden','cloned'])
      assert.deepEqual(await writes(id('C.'+name)),[],name)
  }))

const named = callbacks+`    async def select(self,left,right,mode):
        if mode=='one': left()
        else: right()
    async def relay(self,*,choice):
        saved=self.select(right=second,mode=choice,left=first)
        await saved
    async def run(self):
        await self.relay(choice='one')
    async def swap(self):
        await self.select(right=first,mode='one',left=second)
    async def skipped(self):
        self.select(mode='two',left=first,right=second)
`
test('named selectors and callback slots follow the same guarded await across reordered parameters',
  check({[jobs]:named},async({facts,writes,scan,status,ask})=>{
    const rows = facts.branches.actuals
    assert.deepEqual(rows.map(a=>[a.from,a.index,a.sourceIndex,a.deferred]),[
      [id('C.relay'),3,1,true],[id('C.run'),1,undefined,true],[id('C.swap'),3,undefined,true]
    ])
    const verify = async()=>{
      assert.deepEqual(await writes(id('C.run')),[id('red')])
      assert.deepEqual(await writes(id('C.swap')),[id('blue')])
      assert.deepEqual(await writes(id('C.skipped')),[])
      assert.deepEqual(await writes(id('C.run'),'confirmed'),[])
    }
    await verify()
    const awaits = facts.uncertainties.filter(u=>u.evidence.flow?.consumption==='await')
    for (const u of awaits) await ask('uncertainty resolve',{id:u.id,to:u.evidence.flow.targets[0],rationale})
    await verify()
    const right = facts.uncertainties.find(u=>u.reason.expression==='right()')
    await ask('uncertainty dismiss',{id:right.id,rationale})
    const change = await scan({[jobs]:named.replace("choice='one'","choice='two'")})
    assert(change.stale.includes(right.id))
    assert.equal(await status(right.id),'stale')
    assert.deepEqual(await writes(id('C.run')),[id('blue')])
    assert.equal(change.factsSha,(await scan({},true)).factsSha)
    const patch = await scan({'src/replace.py':'from jobs import C\nC.select=other\n'})
    assert.deepEqual(await writes(id('C.run')),[])
    assert.deepEqual(await writes(id('C.swap')),[])
    assert.equal(patch.factsSha,(await scan({},true)).factsSha)
  }))

test('named branch inputs need a local unambiguous signature without unpacking or variadic slot conflicts',
  check({[jobs]:`red={}
blue={}
def choose(*,mode):
    if mode=='one': red[0]=1
    else: blue[0]=1
def rest(*args,mode):
    if mode=='one': red[1]=1
    else: blue[1]=1
def positional(mode,/,**kwargs):
    if mode=='one': red[2]=1
    else: blue[2]=1
def known(): choose(mode='one')
def mixed(flag): choose(mode='one' if flag else 'two')
def named(opts): choose(mode='one',**opts)
def starred(args): choose(*args,mode='one')
def extra(): rest('other',mode='one')
def by_position(): positional('two',mode='one')
`,[main]:"from jobs import choose\ndef outside(): choose(mode='one')\n"},
  async({facts,writes})=>{
    assert.deepEqual(await writes(id('known'),'confirmed'),[id('red')])
    assert.deepEqual(await writes(id('by_position'),'confirmed'),[id('blue')])
    for(const name of ['mixed','named','starred','extra'])
      assert.deepEqual(await writes(id(name),'confirmed'),[id('blue'),id('red')],name)
    assert.deepEqual(await writes(main+'#outside','confirmed'),[id('blue'),id('red')])
    assert.deepEqual(facts.branches.actuals.map(a=>a.from),['known','mixed','by_position'].map(id))
  }))
