import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {normalize,sourceIndex} from '../core/facts.mjs'
import {bindBranches} from '../core/branches.mjs'
import {hash} from '../core/util.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/demo.py'
const id = name=>file+'#'+name
const source = `rows={}
archive={}
def writer(mode):
    if mode=='read': return rows.get(0)
    if mode=='save':
        rows[0]=mode
    else: archive[0]=mode
def get(): return writer('read')
def save(): return writer('save')
def store(): return writer('store')
def saveOrLoad(x):
    writer('read')
    writer(x)
def loop(x):
    writer(x)
    if x=='read': return
    loop('read')
def caller():
    writer('read')
    loop('read')
def call_both():
    writer('read')
    writer('save')
`
const policy = {modules:{log:'src'},entities:{
  data:{owner:'log',binding:id('rows'),public:['get','save','writer']},
  alt:{owner:'log',binding:id('archive'),public:['store','writer']}
}}
const run = (body,verify,extra={})=>()=>fixture({[file]:body,...extra},async(root,put)=>{
  const ask = (name,args={})=>bus.dispatch(name,args,{root})
  const scan = async(full=false)=>{
    const state = await ask('sync',{full})
    const {facts} = await ask('facts')
    const {model} = await ask('model')
    const {projection} = await ask('projection')
    assert.deepEqual(facts.parseErrors,[])
    assert.deepEqual(projection.branches,facts.branches)
    return {facts,model,projection,...state}
  }
  const writes = (start,opts={})=>ask('effects',{start,kind:'write',...opts})
  const path = (start,end='data')=>ask('trace',{start,end})
  const route = caller=>ask('route',{entity:'data',entry:'writer',caller})
  await verify({ask,put,scan,writes,path,route})
})

test('L1 ownership and L3 witnesses follow only compatible inputs, including repeated calls and cycles',
  run(source,async({ask,scan,writes,path,route,put})=>{
    await ask('policy import',{policy})
    const before = await scan(), {model,projection,facts} = before
    assert.equal(model.verdict,'pass')
    assert.equal(model.diagnostics.length,0)
    assert.equal(facts.accesses.filter(a=>a.kind==='write').length,2)
    assert(!JSON.stringify(facts.branches).includes('"read"'))
    for (const name of ['get','caller']) {
      assert.equal((await writes(name)).truth,'false')
      assert.equal((await path(name)).truth,'false')
      assert.equal((await route(name)).connected,false)
      const c = projection.capabilities.find(c=>c.id===id(name))
      assert.deepEqual(c.effects.map(i=>projection.accesses[i].kind),['read'])
    }
    assert.equal((await path('store','alt')).truth,'true')
    assert.equal((await path('store')).truth,'false')
    assert.equal((await route('store')).total,0)
    const both = await route('call_both')
    assert.equal(both.incoming[0].line,23)
    assert.equal(both.items[0].conditions.length,2)
    assert(both.items[0].conditions.every(g=>g.known))
    assert.deepEqual((await writes('saveOrLoad')).items.map(i=>i.binding).sort(),[id('archive'),id('rows')])
    assert((await path('saveOrLoad')).items.at(-1).conditions.every(g=>!g.known))
    // The original shortest path is impossible. Another, longer unauthorized
    // path remains a violation and has to keep its own witness.
    put({[file]:source.replace("def get(): return writer('read')",
      "def get():\n    writer('read')\n    return pass_on('store')")+"def pass_on(x): writer(x)\n"})
    const changed = await scan()
    const diagnostic = changed.model.diagnostics.find(d=>d.rule==='ENTRY_SCOPE')
    assert.equal(diagnostic.entity,'alt')
    assert.deepEqual(diagnostic.path.calls.map(i=>changed.model.calls[i].to),[id('pass_on'),id('writer')])
    assert.equal((await path('get','alt')).total,3)
    assert.equal(changed.factsSha,(await scan(true)).factsSha)
    put({[file]:source})
    const restored = await scan()
    assert.equal(restored.factsSha,before.factsSha)
    assert.deepEqual(restored.model,model)
  }))

const actions = `log = {}
def fallback(): pass
def route(mode, callback=None):
    if mode == 'record':
        callback()
        log[1] = 2
`
test('forwarded inputs bind after re-export, keep open branches and never follow a reassigned parameter',
  run(`from facade import route as select
def inspect(): select('observe')
def update(): select('record')
def either(mode): select('observe'); select(mode)
def rebound(mode):
    mode = 'record'
    select(mode)
def caller(): rebound('observe')
def unpack(modes): select(*modes)
`,async({ask,put,scan,writes})=>{
    const before = await scan()
    assert(before.facts.branches.actuals.some(r=>r.to==='src/actions.py#route'))
    const inspect = await writes('inspect')
    assert.equal(inspect.truth,'false')
    assert.equal(inspect.counts.frontiers,0)
    assert.equal((await writes('update')).truth,'true')
    assert.equal((await writes('update')).counts.frontiers,1)
    for (const name of ['either','caller','unpack']) {
      assert.equal((await writes(name)).truth,'true',name)
      assert.equal((await writes(name)).counts.frontiers,1)
    }
    const site = before.facts.uncertainties.find(u=>u.reason.expression==='callback()')
    await ask('uncertainty resolve',{id:site.id,to:'src/actions.py#fallback',rationale:'Fixture only.'})
    assert.equal((await writes('inspect')).counts.assumptions,0)
    assert.equal((await writes('update')).counts.assumptions,1)
    put({'src/actions.py':actions.replace("mode == 'record'","mode != 'record'")})
    const changed = await scan()
    assert(changed.stale.includes(site.id))
    assert.equal((await writes('update')).truth,'false')
    assert.equal((await writes('inspect')).truth,'true')
    assert.equal(changed.factsSha,(await scan(true)).factsSha)
  },{'src/facade.py':'from actions import route as route\n','src/actions.py':actions}))

test('only compatible scalar comparisons narrow a branch, without conflating identity or truthiness',
  run(`state = {}
def route(mode):
    if mode == True: state[0]=1
def read(): route('1')
def write(): route(1)
def mutate(mode):
    mode = 1
    if mode == 1: state[0]=1
def arbitrary(): mutate('1')
def identity(mode):
    if mode is True: state[0]=1
def ambiguous(): identity('1')
def repeated(mode):
    if mode=='go': state[0]=mode
def local(selector):
    def nested():
        nonlocal selector
        selector='go'
    nested()
    repeated(selector)
def entry(): local('no')
`,async({scan,writes})=>{
    await scan()
    assert.equal((await writes('read')).truth,'false')
    for (const s of ['write','arbitrary','ambiguous','entry']) assert.equal((await writes(s)).truth,'true',s)
  }))

test('missing or colliding argument witnesses never filter a call and malformed syntax is rejected',()=>{
  const plugin = {id:'lang-test',manifest:{kind:'language'}}, index=sourceIndex({[file]:'X()\n📕 read'})
  const point = line=>({file,line,column:1,end:line})
  const symbols = ['start','target'].map((name,i)=>({...point(i+1),id:id(name),name,kind:'function'}))
  const members = new Map(symbols.map(s=>[s.id,s]))
  const literal = hash('s:log')
  const guard = {...point(2),from:id('target'),column:4,endColumn:8,index:0,when:true,literal}
  const row = {...point(1),from:id('start'),to:id('target'),index:0,literal}
  function bind(actuals,guards=[guard],calls=[row]) {
    const ir = normalize(plugin,{symbols,anchors:[],syntax:{scopes:{},actuals,guards}},index,members,'demo')
    const facts = {calls,uncertainties:[],exports:{}}
    bindBranches(facts,new Map([[file,{ir,plugin:plugin.id}]]),structuredClone(members))
    return facts.branches
  }
  assert.equal(bind([row]).actuals.length,1)
  assert(!bind([row,row]))
  assert(!bind([row],[guard],[]))
  assert(!bind([row],[guard],[row,row]))
  for (const g of [{column:8},{endColumn:10},{line:1},{index:-1},{literal:'s:leak'},{when:0}])
    assert.throws(()=>bind([row],[{...guard,...g}]),{code:'PLUGIN_CONTRACT'})
  assert.throws(()=>bind([{...row,sourceIndex:1}]),{code:'PLUGIN_CONTRACT'})
})

const stress = n=>Array.from({length:n},(_,i)=>i)
const values = stress(66)
const many = `rows = {}
archive = {}
def writer(mode):
    if mode=='save': rows[0]=1
    else: archive[0]=1
def save(): writer('save')
def store():
${values.map(i=>"    writer('other"+i+"')").join('\n')}
`
test('unmatched labels coalesce, real context overflow leaves an explicit gap and no fabricated violation',
  run(many,async({ask,scan,put,writes,path})=>{
    const entities = {data:{...policy.entities.data,public:['save']},alt:{...policy.entities.alt,public:['store']}}
    await ask('policy import',{policy:{...policy,entities}})
    const before = await scan()
    assert.equal(before.model.verdict,'pass')
    assert.equal((await writes('store',{binding:'data'})).truth,'false')
    // All inputs now distinguish real conditions in this function.
    const labels=values.map(i=>"    if mode=='other"+i+"': archive[0]=1").join('\n')
    put({[file]:many.replace('def save()',labels+'\ndef save()')})
    const limited=await scan()
    assert.equal(limited.model.verdict,'review')
    const gaps = limited.model.diagnostics.filter(d=>d.rule==='CONTEXT_LIMIT')
    assert.deepEqual(gaps.map(d=>[d.action,d.truth,d.entity]),[['review','unknown','data']])
    assert(!limited.model.diagnostics.some(d=>d.rule==='ENTRY_SCOPE'))
    const cap = limited.projection.capabilities.find(c=>c.id===id('store'))
    assert(cap.truncated)
    assert(cap.effects.every(i=>limited.projection.accesses[i].binding===id('archive')))
    const q=await writes('store',{binding:'data'})
    assert(q.truncated && !q.complete)
    assert.equal(q.truth,'unknown')
    assert.equal((await path('store')).truth,'unknown')
    assert.equal(limited.factsSha,(await scan(true)).factsSha)
  }))

test('a change in a constant behind a cross-file call chain revokes only dependent dispatches',
  ()=>fixture({'src/entry.ts':`import {relay} from './steps'
class Adapter {
  #send() { relay() }
  call() { this.#send() }
}`},async(root,put)=>{
    const ask = (name,args={})=>bus.dispatch(name,args,{root})
    const code = `export const active=new Map(), inactive=new Map()
const leaf='off', copy=leaf, alias=copy
function select(key:string){
  if(key===alias) active.set(0,1)
  else inactive.set(0,1)
}
function dispatch(){select("on")}
export function relay(){dispatch()}`
    const change = text=>put({'src/steps.ts':text})
    const writes = async()=>(await ask('effects',{start:'call',kind:'write'})).items.map(i=>i.binding)
    change(code)
    const original = await ask('sync')
    const {facts} = await ask('facts')
    const u = facts.uncertainties.find(u=>u.reason.expression==='this.#send()')
    await ask('uncertainty resolve',{id:u.id,to:u.evidence.flow.targets[0],rationale:'Fixture only.'})
    assert.deepEqual(await writes(),['src/steps.ts#inactive'])
    change('// shift\n'+code+'\nfunction independent(){return 9}')
    assert.deepEqual((await ask('sync')).stale,[])
    change(code.replace("'off'","'on'"))
    const after = await ask('sync')
    assert.deepEqual(after.stale,[u.id])
    assert.deepEqual(await writes(),[])
    assert.equal(after.factsSha,(await ask('sync',{full:true})).factsSha)
    change(code)
    assert.equal((await ask('sync')).factsSha,original.factsSha)
    assert.deepEqual(await writes(),[])
  }))

test('an unforwarded parameter still guards a later invocation behind argument-free calls',
  run(`from defs import middle
def entry(): middle('no')
`,async({scan,ask,put,writes})=>{
    const {facts} = await scan()
    const u = facts.uncertainties.find(u=>u.reason.expression==='fn()')
    await ask('uncertainty resolve',{id:u.id,to:'src/defs.py#save',rationale:'Test dispatch.'})
    assert.equal((await writes('entry')).truth,'false')
    put({[file]:"from defs import middle\ndef entry(): middle('yes')\n"})
    const after = await scan()
    assert.deepEqual(after.stale,[u.id])
    assert.equal((await writes('entry')).truth,'unknown')
    assert.equal(after.factsSha,(await scan(true)).factsSha)
  },{'src/defs.py':`red={}
def save(): red[1]=0
def accept(key):
    if key=='yes': fn()
def relay(): accept('yes')
def middle(key):
    if key=='yes': relay()
`}))

test('a skipped branch contributes neither review frontiers nor a sibling entry violation to another caller',
  run(`rows={}
archive={}
def writer(mode, callback=None):
    if mode=='save':
        callback()
        rows[0]=0
    else:
        archive[0]=0
def save(): writer('save')
def store(mode): writer(mode)
def mixed():
    store('other')
    save()
def read(): writer('other')
`,async({ask,scan,route,writes,path})=>{
    const entities = {data:{...policy.entities.data,public:['writer','save']},alt:{...policy.entities.alt,public:['writer','store']}}
    await ask('policy import',{policy:{...policy,entities}})
    const {model} = await scan()
    assert(model.diagnostics.some(d=>d.rule==='ENTRY_SCOPE' && d.entity==='data'))
    const check = await route('read')
    assert.equal(check.truth,'false')
    assert.deepEqual(check.uncertainFrontiers,[])
    assert.equal((await path('read')).truth,'false')
    const mixed = await writes('mixed',{binding:'data'})
    assert.equal(mixed.total,1)
    assert.equal(mixed.items[0].diagnostics,undefined)
    assert.equal((await writes('store',{binding:'data'})).items[0].diagnostics[0].rule,'ENTRY_SCOPE')
  }))

const routed = `red={}
blue={}
yellow={}
def warn(): yellow[0]=True
def save(): red[0]=True
class Store:
    def submit(self, option, callback):
        if option=='write': callback()
        else: blue[0]=True
    def left(self): self.submit('write', save)
    def right(self): self.submit('write', warn)
    def skip(self): self.submit('hold', save)
    def maybe(self,opt): self.submit(opt, warn)
`
test('a declared method at a framework boundary binds only its own literal and callback',
  run(routed,async({ask,scan,put,writes})=>{
    const actions = async name=>(await writes('Store.'+name,{view:'possible'})).items.map(r=>r.binding).sort()
    const original = await scan()
    const inputs = original.facts.branches.actuals.filter(a=>a.to===id('Store.submit'))
    assert.equal(inputs.length,4)
    assert.equal(inputs.filter(a=>a.literal).length,3)
    assert.equal(inputs.find(a=>a.from===id('Store.maybe')).sourceIndex,1)
    for (const edge of inputs) {
      const u = original.facts.uncertainties.find(u=>u.id===edge.uncertaintyId)
      assert.equal(u.layer,'framework')
      assert.deepEqual(u.evidence.flow.targets,[edge.to])
      assert(!original.facts.calls.some(c=>c.to===edge.to))
    }
    for (const [name,want] of Object.entries({left:['red'],right:['yellow'],skip:['blue'],maybe:['blue','yellow']})) {
      assert.deepEqual(await actions(name),want.map(id),name)
      assert.equal((await writes('Store.'+name,{view:'confirmed'})).total,0)
    }
    assert.deepEqual(await actions('submit'),[id('red'),id('yellow')])
    assert.deepEqual((await writes('Store.submit')).items.map(r=>r.binding),[id('blue')])
    const left = inputs.find(a=>a.from===id('Store.left'))
    await ask('uncertainty resolve',{id:left.uncertaintyId,to:left.to,rationale:'Review just the declared method'})
    assert.deepEqual(await actions('left'),[id('red')])
    assert.deepEqual(await actions('right'),[id('yellow')])
    const edge = inputs.find(a=>a.from===id('Store.skip'))
    await ask('uncertainty resolve',{id:edge.uncertaintyId,to:edge.to,rationale:'Check invalidation only'})
    assert.deepEqual((await writes('Store.skip')).items.map(r=>r.binding),[id('blue')])
    assert.deepEqual(await actions('skip'),[])
    put({'src/other.py':'from demo import Store\nStore.submit = other\n'})
    const changed = await scan()
    assert(changed.stale.includes(edge.uncertaintyId))
    assert(changed.stale.includes(left.uncertaintyId))
    assert(!changed.facts.branches?.actuals.some(a=>a.to===edge.to))
    assert.deepEqual(await actions('skip'),[])
    assert.equal(changed.factsSha,(await scan(true)).factsSha)
    put({'src/other.py':''})
    assert.equal((await scan()).factsSha,original.factsSha)
    assert.deepEqual(await actions('skip'),[id('blue')])
    assert.equal((await writes('Store.skip',{view:'confirmed'})).total,0)
  },{'src/other.py':''}))
