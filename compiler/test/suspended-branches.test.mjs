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
