import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file='src/handlers.py', patch='src/replace.py'
const id=name=>file+'#'+name
const sample=(program,check)=>()=>fixture({[file]:program},async(root,put)=>{
  const ask=(cmd,args={})=>bus.dispatch(cmd,args,{root,actor:'human'})
  const scan=async(changes={},full=false)=>{
    put(changes)
    const sync=await ask('sync',{full})
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {...sync,facts}
  }
  const paths=async(name,view='possible')=>ask('effects',{start:id('C.'+name),kind:'write',view})
  const names=async(name,view)=>(await paths(name,view)).items.map(i=>i.binding).sort()
  await check({ask,scan,paths,names,...await scan()})
})

const source=`red={}
blue={}
def save(): red[0]=1
def alternate(): blue[0]=1
class C:
    async def entry(self,flag): await self.gate('red' if flag else 'orange')
    async def other(self): await self.gate('blue')
    async def drop(self): self.gate('red')
    async def later(self):
        task=self.gate('blue')
        await task
    async def gate(self,k):
        if k in ('red','orange'): self.step(save)
        else: self.step(alternate)
    def step(self,cb): cb()`

test('the same guarded coroutine uses only the arguments of each actual creation',sample(source,
  async({facts,ask,paths,names,scan})=>{
    assert(!facts.calls.some(e=>e.to===id('C.gate')))
    assert.deepEqual(facts.branches.actuals.map(a=>[a.line,a.deferred]),[[6,true],[7,true],[10,true]])
    const awaits=facts.uncertainties.filter(u=>u.evidence.flow?.consumption==='await')
    assert.equal(awaits.length,3)
    for (const [name,line,binding] of [['entry',6,'red'],['other',7,'blue'],['later',10,'blue']]) {
      const u=awaits.find(a=>a.enclosing===id('C.'+name))
      const [creator]=u.evidence.flow.activation
      assert.equal(creator.conditional,true)
      assert.equal(creator.line,line)
      assert.equal(creator.to,id('C.gate'))
      assert.deepEqual(await names(name),[id(binding)])
      const result=await paths(name)
      assert.equal(result.staticTruth,'unknown')
      assert.deepEqual(result.items[0].path[0].activation,[creator])
      assert.deepEqual(await names(name,'confirmed'),[])
      await ask('uncertainty resolve',{id:u.id,to:creator.to,rationale:'Only this call supplies the awaited body.'})
      assert.deepEqual(await names(name),[id(binding)])
    }
    assert.deepEqual(await names('drop'),[])
    const changed=await scan({[patch]:'from handlers import C\nC.gate=other\n'})
    for (const u of awaits) assert(changed.stale.includes(u.id))
    for (const name of ['entry','other','drop','later']) {
      assert.deepEqual(await names(name),[])
      assert.deepEqual(await names(name,'confirmed'),[])
      assert.equal((await paths(name)).complete,false)
    }
    assert.equal((await scan({},true)).factsSha,changed.factsSha)
    await scan({[patch]:null})
    for (const u of awaits) assert.equal((await ask('uncertainty inspect',{id:u.id})).uncertainty.status,'stale')
    assert.deepEqual(await names('later'),[id('blue')])
  }))

for (const delayed of [false,true]) {
  const before=`log={}
def save(): log[0]=1
class C:
    async def entry(self,flag): await self.gate('red' if flag else 'orange')
    async def gate(self,k):
        if k in ('red','orange'): self.step(save)
    def step(self,cb): cb()`.replace('await self.gate(\'red\' if flag else \'orange\')',
    delayed?"\n        future=self.gate('red' if flag else 'orange')\n        await future":"await self.gate('red' if flag else 'orange')")
  test('changing an input expires the review inside an awaited method / '+(delayed?'delayed':'immediate'),sample(before,
    async({facts,scan,ask,names})=>{
      const cb=facts.uncertainties.find(u=>u.reason.expression==='cb()')
      await ask('uncertainty resolve',{id:cb.id,to:id('save'),rationale:'The reviewed body supplied this callback.'})
      assert.deepEqual(await names('step','confirmed'),[id('log')])
      assert.equal((await scan({[file]:'\n'+before})).stale.length,0)
      const changed=await scan({[file]:before.replace("else 'orange'","else 'blue'")})
      assert(changed.stale.includes(cb.id))
      assert.deepEqual(await names('step','confirmed'),[])
      assert.equal((await scan({},true)).factsSha,changed.factsSha)
    }))
}

test('guarded asynchronous methods preserve distinct callbacks at the point of consumption',sample(`
red, blue = {}, {}
def first(): red[1]=1
def second(): blue[1]=1
class C:
    async def run(self,cb): cb()
    async def immediate(self): await self.run(first)
    async def stored(self):
        task=self.run(second)
        await task
    async def discarded(self): self.run(first)
`,async({names})=>{
  assert.deepEqual(await names('immediate'),[id('red')])
  assert.deepEqual(await names('stored'),[id('blue')])
  assert.deepEqual(await names('discarded'),[])
}))
