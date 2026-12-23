import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/providers.py'
const id = name=>file+'#'+name
const code = `messages = []
class Component:
    def __init__(self,key):
        self.label=key
        self.sink=self.open()
    def open(self):
        target=Writer(self.label)
        return target
    def reset(self):
        self.sink=None
        self.sink=self.open()
    def notify(self):
        self.sink.send()
    def subscribe(self):
        self.sink.accept(post)
    def submit(self):
        self.sink.execute('action')
class Writer:
    def __init__(self,label):
        self.key=label
    def send(self):
        messages.append(1)
    def execute(self,cmd):
        self.send()
    def accept(self,f): f()
class Other:
    def send(self): pass
def post(): pass
def make(): return Component('active')
`
const run = (source,check)=>()=>fixture({[file]:source},async(root,put)=>{
  const api = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  const scan = async(full=false)=>{
    const {factsSha,stale} = await api('sync',{full})
    const {facts} = await api('facts')
    assert.deepEqual(facts.parseErrors,[])
    const use = expr=>facts.uncertainties.find(u=>u.reason.expression===expr)
    const dispatch = expr=>use(expr)?.evidence.flow
    return {facts,factsSha,stale,use,dispatch}
  }
  const writes = (name,view='possible')=>api('effects',{start:id(name),kind:'write',view})
  await check(await scan(),{api,put,scan,writes})
})

test('a constructor and an instance assigned by a factory supply only declared candidates',
  run(code,async({facts,dispatch,use},{api,writes})=>{
    const constructor = dispatch("Component('active')")
    assert.deepEqual(constructor.targets,[id('Component.__init__')])
    const attached = dispatch('self.sink.send()')
    assert.deepEqual(attached.targets,[id('Writer.send')])
    assert.equal(attached.open,true)
    assert.equal(attached.declared,true)
    assert(attached.origins.includes(id('Component.sink')))
    assert(attached.origins.includes(id('Component.open')))
    assert(attached.steps.some(step=>step.channel==='property' && step.selected))
    assert.deepEqual(dispatch('f()').targets,[id('post')])
    const inputs = facts.functionInputs.filter(s=>s.target===id('post'))
    assert.equal(inputs.length,1)
    assert.equal(inputs[0].index,1)
    assert.equal(use("self.sink.execute('action')").subject.kind,'resource')
    for (const name of ['Component.notify','Component.submit']) {
      const response = await writes(name)
      assert.deepEqual(response.items.map(x=>x.binding),[id('messages')])
      assert.equal(response.truth,'unknown')
      assert.equal((await writes(name,'confirmed')).total,0)
      assert(!facts.calls.some(c=>c.from===id(name)))
    }
    const {context} = (await api('bindings context',{ids:[use('self.sink.send()').id]})).items[0]
    assert(context.sources.some(s=>s.symbol===id('Writer.send')))
    assert(context.sources.some(s=>s.symbol===id('Component.open')))
  }))

test('indeterminate stores, descriptor overrides and patched declarations cannot bind by name',run(code,
  async(_, {scan,put,writes})=>{
    for (const changed of [
      code.replace('self.sink=None','self.sink=dynamic()'),
      code.replace('self.sink=None','self.sink=Other()'),
      code.replace('class Writer:', '@decorate\nclass Writer:'),
      code.replace('    def send(self):','    @replace\n    def send(self):'),
      code+'Writer.send = post\n',
      code.replace('self.sink=None','self.sink.send = post'),
      code.replace('target=Writer(self.label)','target=Writer(self.label) if cond else Other()')
    ]) {
      put({[file]:changed})
      const {dispatch} = await scan()
      assert.notEqual(dispatch('self.sink.send()')?.role,'invoke',changed)
      assert.equal((await writes('Component.notify')).total,0)
    }
  }))

test('source replacement expires a decision, removes its edge and agrees with a cold analysis',
  run(code,async({use},{put,scan,writes,api})=>{
    const u = use('self.sink.send()')
    await api('uncertainty resolve',{id:u.id,to:id('Writer.send'),rationale:'Checked implementation for testing.'})
    assert.equal((await writes('Component.notify','confirmed')).total,1)
    put({[file]:code.replace('Writer(self.label)','Other()')})
    const next = await scan()
    assert(next.stale.includes(u.id))
    assert.deepEqual(next.dispatch('self.sink.send()').targets,[id('Other.send')])
    assert.equal((await writes('Component.notify','confirmed')).total,0)
    assert.equal(next.factsSha,(await scan(true)).factsSha)
  }))

test('a replaced factory, substituted receiver or cleared slot expires a reviewed dispatch',
  run(code,async(initial,{put,scan,writes,api})=>{
    for (const changed of [
      code+'Component.open=lambda self: Other()\n',
      code+'setattr(Component, "open", lambda self: Other())\n',
      code+'alias=Component\nalias.__init__ = post\n',
      code.replace('return target','target.send = post\n        return target'),
      code.replace('class Writer:', 'class Writer:\n    def __new__(cls): return Other()'),
      code.replace('class Writer:', 'class Writer:\n    def __getattribute__(self,key): return post'),
      code.replace('self.sink=self.open()', 'self.sink=self.open()\n        self.sink=None'),
      code.replace('self.sink.send()', 'self.sink=None\n        self.sink.send()')
    ]) {
      put({[file]:code})
      const {use} = await scan()
      const u = use('self.sink.send()')
      await api('uncertainty resolve',{id:u.id,to:id('Writer.send'),rationale:'Synthetic delegate selection.'})
      assert.equal((await writes('Component.notify','confirmed')).truth,'true')
      put({[file]:changed})
      const next = await scan()
      assert(next.stale.includes(u.id),changed)
      assert.equal((await writes('Component.notify','confirmed')).truth,'unknown')
      assert(!(await writes('Component.notify')).items.some(hit=>hit.binding===id('messages')),changed)
      assert.equal(next.factsSha,(await scan(true)).factsSha)
    }
  }))
