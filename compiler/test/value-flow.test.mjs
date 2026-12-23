import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {candidateIds} from '../core/facts.mjs'
import {fixture} from './helpers.mjs'

const probes = {
  ts: {
    'src/impl.ts': 'export const book = new Map(); export function record(k) { book.set(k,1) }',
    'src/router.ts': 'export function invoke(x, cb) { cb(x) }',
    'src/main.ts': "import {record} from './impl'; import {invoke} from './router'; function pass(f) { invoke(2, f) } export function enter(){pass(record)}"
  },
  py: {
    'src/impl.py': 'book = {}\ndef record(k): book[k]=1',
    'src/router.py': 'def invoke(x, cb): cb(x)',
    'src/main.py': "from impl import record\nfrom router import invoke\ndef pass_to(f): invoke(cb=f, x=2)\ndef enter(): pass_to(record)"
  },
  go: {
    'src/impl.go': 'package main\nvar book = map[int]int{}\nfunc record(k int){book[k]=1}\n',
    'src/router.go': 'package main\nfunc invoke(x int,cb func(int)){cb(x)}\n',
    'src/main.go': 'package main\nfunc pass(f func(int)){invoke(2,f)}\nfunc enter(){pass(record)}\n'
  },
  java: {
    'src/Impl.java':'import java.util.Map; class Impl {static Map<Integer,Integer> book; static void record(Integer k){book.put(k,1);}}',
    'src/Router.java':'import java.util.function.Consumer; class Router {static void invoke(Integer x,Consumer<Integer> cb){cb.accept(x);}}',
    'src/Main.java':'import java.util.function.Consumer; class Main {static void pass(Consumer<Integer> f){Router.invoke(2,f);} static void enter(){pass(Impl::record);}}'
  }
}

for (const [ext,files] of Object.entries(probes)) test('Argument forwarding supplies open candidates, never calls: '+ext,
  ()=>fixture(files,async root=>{
    const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root})
    await ask('sync')
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const u = facts.uncertainties.find(x=>x.enclosing.endsWith('#invoke'))
    const target = Object.keys(files)[0]+'#record'
    assert(u,ext)
    assert.equal(u.evidence.candidateSetClosed,false)
    assert.deepEqual(u.evidence.flow?.targets,[target])
    assert.equal(u.evidence.flow.role,'invoke')
    assert.equal(u.evidence.flow.steps.filter(s=>s.kind==='argument').length,2)
    assert(candidateIds(facts,u).includes(target))
    assert(!facts.calls.some(c=>c.to===target))
    assert(facts.accesses.some(a=>a.from===target && a.kind==='write'))
    const {context} = (await ask('bindings context',{ids:[u.id]})).items[0]
    assert(context.sources.some(s=>s.symbol===target))
    assert(context.sources.some(s=>s.symbol?.endsWith('#enter')))
    assert.equal(context.issue.evidence.flow.digest,u.evidence.flow.digest)
    assert.equal((await ask('trace',{start:'enter',end:'record'})).truth,'unknown')
  }))

const tables = {
  ts:"function red(){} function blue(){} const routes = {x:red,y:blue}; function fixed(){routes['x']()} function choose(key){routes[key]()}",
  py:"def red(): pass\ndef blue(): pass\nroutes={'x':red,'y':blue}\ndef fixed(): routes['x']()\ndef choose(key): routes[key]()",
  go:'package table\nfunc red(){}\nfunc blue(){}\nvar routes = map[string]func(){"x":red,"y":blue}\nfunc fixed(){routes["x"]()}\nfunc choose(key string){routes[key]()}\n'
}
for (const [ext,src] of Object.entries(tables)) test('Registry distinguishes known keys and unknown keys: '+ext,
  ()=>fixture({['src/table.'+ext]:src},async root=>{
    await bus.dispatch('sync',{}, {root})
    const {facts} = await bus.dispatch('facts',{}, {root})
    const names = fn=>facts.uncertainties.filter(u=>u.enclosing.endsWith('#'+fn)).flatMap(u=>
      u.evidence.flow?.targets.map(id=>id.split('#')[1]) ?? []).sort()
    assert.deepEqual(names('fixed'),['red'])
    assert.deepEqual(names('choose'),['blue','red'])
    assert(!facts.calls.some(e=>e.to.endsWith('#red') || e.to.endsWith('#blue')))
  }))

const scenario = (files,check)=>fixture(files,async(root,put)=>{
  const run = (name,args={},services={})=>bus.dispatch(name,args,{root,...services})
  const {generationId} = await run('sync')
  const {facts} = await run('facts')
  assert.deepEqual(facts.parseErrors,[])
  await check({run,facts,generationId,put})
})

test('callbacks lists supplied values separately from invocations and paginates one committed view',()=>scenario({
  'src/delivery.ts': `
    const log = new Set()
    function send(k){log.add(k)}
    function echo(k){log.has(k)}
    function receive(f){f(3)}
    export function register(api){api.attach(send); api.listen(echo)}
    export function start(){receive(send)}
  `
},async ({run,facts,generationId})=>{
  const {annotations} = bus.mcpTools().find(t=>t.name==='invaria_callbacks')
  assert(annotations.readOnlyHint)
  const initial = await run('history')
  const view = await run('callbacks',{start:'register',generationId,limit:1})
  assert.deepEqual([view.total,view.nextOffset,view.view],[2,1,'inputs'])
  const first = view.items[0]
  assert.equal(first.invocation,'unknown')
  assert.equal(first.index,0)
  assert.equal(first.callee,undefined)
  assert.equal(first.provenance,'static')
  const next = await run('invaria_callbacks',{start:'register',offset:1,limit:1,generationId})
  assert.notEqual(first.target,next.items[0].target)
  assert.equal(next.nextOffset,undefined)
  assert.equal((await run('callbacks',{target:'send'})).total,2)
  const {items:[call],total} = await run('callbacks',{view:'invocations',target:'send'})
  assert.equal(total,1)
  assert.equal(call.from,'src/delivery.ts#receive')
  assert.equal(call.provenance,'candidate')
  assert.equal(call.status,'pending')
  assert(!facts.calls.some(e=>e.to===first.target))
  for (const view of ['confirmed','possible'])
    assert.equal((await run('effects',{start:'register',view})).total,0)
  assert.equal((await run('effects',{start:'start',view:'possible'})).total,1)
  await assert.rejects(run('callbacks',{generationId:generationId+1}),{code:'GENERATION_CHANGED'})
  await assert.rejects(run('callbacks',{target:'missing'}),{code:'UNKNOWN_TARGET'})
  assert.deepEqual(await run('history'),initial)
}))

test('a decorator factory, its input and the declaration it wraps have different roles',()=>scenario({
  'src/plug.py': `
def adapt(check):
    def wrap(fn):
        def use(v): return check(v)
        return use
    return wrap

def accept(v): return v>0

@adapt(accept)
def run(v): return v
`
},async ({facts,run})=>{
  assert.equal(facts.calls.length,0)
  const {items} = await run('callbacks')
  assert.equal(items.length,2)
  assert.equal(items.find(x=>x.kind==='argument').target,'src/plug.py#accept')
  assert.equal(items.find(x=>x.kind==='decorate').target,'src/plug.py#run')
  const {items:[u]} = await run('callbacks',{view:'invocations'})
  assert.deepEqual(u.targets,['src/plug.py#accept'])
  assert(u.declared && u.steps[0].declared)
  assert(!facts.calls.some(c=>c.to==='src/plug.py#run'))
}))

test('a forwarded default, a keyword-only parameter and a positional-only parameter cannot be conflated',()=>scenario({
  'src/options.py': `
def add(): pass
def sub(): pass
def skip(): pass
def execute(job=add, /, *, finish):
    job()
    finish()
def entry():
    execute(finish=sub)
def shadow(execute):
    execute(skip, finish=skip)
`
},({facts})=>{
  const ids = expr=>facts.uncertainties.find(u=>u.reason.expression===expr).evidence.flow.targets
  assert.deepEqual(ids('job()'),['src/options.py#add'])
  assert.deepEqual(ids('finish()'),['src/options.py#sub'])
}))

test('value flow follows call results and imported registrations but never passes the outer argument to the inner call',()=>scenario({
  'src/ops.ts': `export const book = new Map()
export const topics = new Map()
export function blue(k){ book.set(k,2) }
export function red(k){ book.set(k,1) }
export function bind(k,f){topics.set(k,f)}`,
  'src/start.ts': `import {topics, red, blue, bind} from './ops'
function expose(cb){cb(0); return blue}
export function run(){ expose(red)(blue); topics.get('news')(0) }
bind('news', red)`
},async ({run,facts})=>{
  const first = facts.uncertainties.find(u=>u.reason.expression==='cb(0)')
  assert.deepEqual(first.evidence.flow.targets,['src/ops.ts#red'])
  const lookup = facts.uncertainties.find(u=>u.reason.expression==="topics.get('news')(0)")
  assert.deepEqual(lookup.evidence.flow.targets,['src/ops.ts#red'])
  const outer = facts.uncertainties.find(u=>u.reason.expression==='expose(red)(blue)')
  assert.deepEqual(outer.evidence.flow.targets,['src/ops.ts#blue'])
  assert((await run('effects',{start:'run',view:'possible'})).items.some(e=>e.binding==='src/ops.ts#book'))
  assert(!facts.calls.some(c=>c.to==='src/ops.ts#red'||c.to==='src/ops.ts#blue'))
}))

test('a Map.get returns a possible function independently of the lookup and the earlier registration',()=>scenario({
  'src/memo.ts': `const actions = new Map()
const log = new Map()
function apply(){ log.set('start',1) }
function setup(){actions.set('run',apply)}
function run(){actions.get('run')()}
function other(){actions.get('stop')()}`
},async({run})=>{
  const args={view:'possible',binding:'log',kind:'write'}
  for (const start of ['setup','other']) assert.equal((await run('effects',{...args,start})).total,0)
  const r = await run('effects',{...args,start:'run'})
  assert.equal(r.total,1)
  assert.equal(r.truth,'unknown')
  assert.equal(r.items[0].path[0].provenance,'candidate')
  assert.equal((await run('effects',{start:'run',binding:'log'})).total,0)
}))

test('aliases do not survive mutation, variable shadowing or unbound namespace imports',()=>scenario({
  'src/target.js': 'exports.handle = function work(){}',
  'src/run.js': `var mod = require('./target')
function use(cb){cb()}
function pass(f){ use(f) }
function change(f){ f = 0; pass(f) }
function install(require){
    let mod = require('./target')
    pass(mod.handle)
}
function unrelated(api){api.listen(mod.handle)}
mod = replacement
`
},async({run})=>{
  assert.equal((await run('callbacks')).total,0)
  assert.equal((await run('callbacks',{view:'invocations'})).total,0)
}))

test('Java distinguishes an explicit functional contract and an actual reflective invocation',()=>scenario({
  'src/Task.java': `import java.util.function.BiFunction;
import java.lang.reflect.Method;
class Task {
  static String go(Integer x, String y){return y;}
  static void consume(BiFunction<Integer,String,String> cb){cb.apply(1,"s"); cb.equals(null);}
  static void enter(){consume(Task::go);}
  static Object inspect(Method m) throws Exception {return m.invoke(null);}
}`
},async({facts,run})=>{
  const {items:[u],total}=await run('callbacks',{view:'invocations'})
  assert.equal(total,1)
  assert.deepEqual(u.targets,['src/Task.java#go'])
  assert(facts.uncertainties.some(v=>v.kind==='reflection' && v.enclosing.endsWith('#inspect') && !v.evidence.flow))
}))
