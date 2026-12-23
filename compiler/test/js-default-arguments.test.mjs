import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const ts = 'src/open.ts', js = 'src/use.js'
const sample = (files,check)=>()=>fixture(files,async(root,put)=>{
  const ask = (name,args={})=>bus.dispatch(name,args,{root})
  const effects = (start,view='confirmed')=>ask('effects',{start,kind:'write',view})
  const writes = async(start,view)=>(await effects(start,view)).items.map(i=>i.binding.split('#')[1]).sort()
  const model = async()=>(await ask('model')).model
  await ask('sync',files['invaria.json'] ? {initFromRepo:true} : {})
  const {facts} = await ask('facts')
  assert.deepEqual(facts.parseErrors,[])
  await check({ask,put,model,facts,effects,writes})
})

const defaults = `export const first=new Map(),second=new Map(),body=new Map()
function reserve(){first.clear();return 1}
function audit(){second.clear();return 2}
export function open(this:void,a:unknown=reserve(),b:unknown=audit()){body.clear()}`
const cases = defaults+`
function omitted(){open()}
function zero(){open(0)}
function supplied(){open(false,'')}
function nulls(){open(null,null)}
function fractions(){open(-0.25,1.5)}
function explicit(){open(undefined,2)}
function trailing(){open('undefined',undefined)}
function immediate(){open(void audit(),0)}
function alias(){const absent=undefined;open(1,absent)}
function relay(input?:unknown){open(input,0)}
function forwarded(){relay(null)}
function forwardedMissing(){relay()}
function both(){open(1,2);open()}
`
const known = async (effects,start)=> (await effects(start)).items.find(i=>i.binding.endsWith('#first'))
  .path.find(e=>e.conditions).conditions[0].known

test('JS defaults test original input slots, ignoring a TypeScript this declaration and preserving body effects',
  sample({[ts]:cases},async({facts,writes,effects})=>{
    const {guards,actuals} = facts.branches
    const line = g=>cases.split('\n')[g.line-1].slice(g.column-1,g.endColumn-1)
    assert.deepEqual(guards.map(g=>[g.index,line(g)]),[[0,'reserve()'],[1,'audit()']])
    const literals = caller=>actuals.filter(a=>a.from===ts+'#'+caller).map(a=>a.literal)
    assert.deepEqual(literals('omitted'),guards.map(g=>g.literal))
    assert.equal(literals('explicit')[0],guards[0].literal)
    assert.notEqual(literals('nulls')[0],guards[0].literal)
    assert.notEqual(literals('trailing')[0],guards[0].literal)
    const all = ['body','first','second']
    for (const [start,expected] of Object.entries({
      open:all,omitted:all,zero:['body','second'],supplied:['body'],nulls:['body'],fractions:['body'],
      explicit:['body','first'],trailing:['body','second'],immediate:all,alias:['body','second'],
      relay:['body','first'],forwarded:['body'],forwardedMissing:['body','first'],both:all
    })) assert.deepEqual(await writes(start),expected,start)
    assert.equal(await known(effects,'omitted'),true)
    assert.equal(await known(effects,'forwardedMissing'),true)
    assert.equal(await known(effects,'relay'),false)
    assert.equal(await known(effects,'open'),false)
  }))

test('opaque arguments, spread positions, rest parameters and shadowed names never imply a missing value',
  sample({[js]:`const first=new Map(),second=new Map()
function start(){first.clear();return 0}
function finish(){second.clear();return 0}
function pair(x=start(),y=finish()){}
function opaque(input){pair(input,1)}
function shadow(undefined){pair(undefined,1)}
function local(){const undefined=3;pair(undefined,1)}
function pass(){shadow('ok')}
function incoming(undefined){pair(1,undefined)}
function unknown(){pair(source(),1)}
function spread(xs){pair(...xs,1)}
function prefix(xs){pair(false,...xs)}
function rest(...items){pair(items[0],1)}
function rewrite(v){v=source();pair(v,1)}
function assigned(){rewrite(0)}
function volatile(x=source()){pair(x,1)}
function rebound(){volatile(1)}
function element({x=start()}={}){}
function empty(){element({})}
`},async({facts,writes,effects})=>{
    const at = name=>facts.branches.actuals.filter(a=>a.from===js+'#'+name)
    assert.deepEqual(at('spread'),[])
    assert.deepEqual(at('prefix').map(a=>a.index),[0])
    assert(!at('shadow')[0].literal)
    assert(!at('unknown').some(a=>a.index===0))
    assert.equal(await known(effects,'unknown'),false)
    for (const [name,expected] of Object.entries({
      opaque:['first'],shadow:['first'],local:[],pass:[],incoming:['second'],unknown:['first'],
      spread:['first','second'],prefix:['second'],rest:['first'],assigned:['first'],rebound:['first'],empty:['first']
    })) assert.deepEqual(await writes(name),expected,name)
  }))

test('null, undefined and numeric arguments retain distinct equality and default tests across imports',
  sample({[ts]:defaults+`
export function select(value:unknown){
  if(value===undefined) first.clear()
  if(value===null) second.clear()
  if(value===1.5) body.clear()
}`,
  [js]:`import {open,select} from './open'
function missing(){open()}
function present(){open(0,1)}
function useNull(){select(null)}
function absent(){select(undefined)}
function useVoid(){select(void 0)}
function decimal(){select(1.5)}
function valid(){select('null')}`},async({writes,effects,facts})=>{
    for (const [name,expected] of Object.entries({
      missing:['body','first','second'],present:['body'],useNull:['second'],absent:['first'],
      useVoid:['first'],decimal:['body'],valid:[]
    })) assert.deepEqual(await writes(name),expected,name)
    // Imported formal parameters are unavailable in the caller's syntax.
    assert.equal(await known(effects,'missing'),false)
    assert(!facts.branches.actuals.some(a=>a.from===js+'#missing'))
  }))

test('generator creation and default evaluation stay separate from consumption and Python definition-time effects',
  sample({[js]:`const eager=new Map(),later=new Map()
function setup(){eager.clear();return 0}
function* series(item=setup()){later.clear();yield item}
function factory(){return series(false)}
function omitted(){return series()}
function consume(){series(null).next()}
const arrow=(arg=setup())=>arg
function skip(){arrow(false)}
function use(){arrow()}`,
  'src/defs.py':`initial={}
called={}
def stamp():
    initial[0]=1
    return 1
def target(value=stamp()): called[value]=1
def defaulted(): target()
def supplied(): target(None)
def outer():
    def inner(x=stamp()): called[x]=2
    return inner
`},async({writes})=>{
    assert.deepEqual(await writes('skip'),[])
    assert.deepEqual(await writes('use'),['eager'])
    assert.deepEqual(await writes('factory'),[])
    assert.deepEqual(await writes('omitted'),['eager'])
    for (const name of ['factory','omitted']) assert.deepEqual(await writes(name,'deferred'),['later'])
    assert.deepEqual(await writes('consume'),[])
    assert.deepEqual(await writes('consume','possible'),['later'])
    for (const name of ['src/defs.py#<module>','outer']) assert.deepEqual(await writes(name),['initial'])
    for (const name of ['defaulted','supplied']) assert.deepEqual(await writes(name),['called'])
  }))

test('branded methods and explicit prototype calls test defaults at the adjusted runtime position',
  sample({[ts]:`const start=new Map(),body=new Map()
function seed(){start.clear();return 0}
export class Batch {
  #work(arg:unknown=seed()){body.clear()}
  apply(this:Batch,arg:unknown=seed()){body.clear()}
  known(){this.#work('on')}
  missing(){this.#work()}
  direct(){Batch.prototype.apply.call(this,0)}
  nil(){Batch.prototype.apply.apply(this,[null])}
  none(){Batch.prototype.apply.call(this)}
  absent(){Batch.prototype.apply.apply(this,[undefined])}
  dynamic(arg:unknown){Batch.prototype.apply.call(this,arg)}
}`},async({facts,ask,writes})=>{
    for (const name of ['known','missing','direct','nil','none','absent','dynamic']) {
      const expected = ['known','direct','nil'].includes(name) ? ['body'] : ['body','start']
      assert.deepEqual(await writes(name,'possible'),expected,name)
      assert.deepEqual(await writes(name),[])
    }
    const u = facts.uncertainties.find(u=>u.reason.expression==="this.#work('on')")
    await ask('uncertainty resolve',{id:u.id,to:u.evidence.flow.targets[0],rationale:'Reviewed private invocation.'})
    assert.deepEqual(await writes('known'),['body'])
    assert.deepEqual(await writes('missing','possible'),['body','start'])
  }))

const policy = {modules:{app:'src'},entities:{
  red:{owner:'app',binding:ts+'#first',public:['reserve']},
  green:{owner:'app',binding:ts+'#second',public:['submit']}
}}
const store = `export const first=new Map(),second=new Map()
export function reserve(){first.clear();return 1}
`
test('entry scope and effect proofs only include a default write when its expression can execute',
  sample({[ts]:store+`function apply(this:void,arg:unknown=reserve()){second.clear()}
export function submit(){apply(null)}`,'invaria.json':policy},async({model,ask,put,writes})=>{
    assert.equal((await model()).verdict,'pass')
    for (const supplied of ['','undefined','void 0','null','false','0']) {
      put({[ts]:store+`function apply(this:void,arg:unknown=reserve()){second.clear()}
export function submit(){apply(${supplied})}`})
      await ask('sync')
      const active = ['','undefined','void 0'].includes(supplied)
      const m = await model()
      assert.equal(m.verdict,active?'blocked':'pass',supplied)
      assert.deepEqual(m.diagnostics.filter(d=>d.rule==='ENTRY_SCOPE').map(d=>d.entity),active?['red']:[])
      assert.deepEqual(await writes('submit'),active?['first','second']:['second'])
      assert.equal((await ask('trace',{start:'submit',end:'red'})).truth,active?'true':'false')
    }
  }))

const controlled = store+`function hook(this:void,cb:()=>void,token:unknown=cb()){second.clear()}
export function submit(cb:()=>void){hook(cb,42)}
export function other(cb:()=>void){hook(cb)}
export function dynamic(cb:()=>void,value:unknown){hook(cb,value)}
`
test('a review of a default callback stays local to reachable calls and expires on a caller change',
  sample({[ts]:controlled,'invaria.json':policy},async({ask,model,effects,writes,put})=>{
    const before = await model()
    const u = before.uncertainties.find(u=>u.reason.expression==='cb()')
    assert.deepEqual(u.entities,[])
    assert.equal(u.truth,'unknown')
    assert.equal(before.verdict,'pass')
    assert.equal((await effects('submit')).complete,true)
    for (const name of ['hook','other','dynamic']) assert.equal((await effects(name)).complete,false)
    const {items} = await ask('bindings context',{ids:[u.id]})
    const evidence = items[0].context.issue.branchEvidence
    assert.equal(evidence.exhaustive,false)
    assert.deepEqual(evidence.comparisons.map(row=>[row.call.from,row.parameterIndex,row.inputMatchesCondition]),
      [[ts+'#submit',1,false],[ts+'#other',1,true],[ts+'#dynamic',1,null]])
    assert(!/[0-9a-f]{64}/.test(JSON.stringify(evidence)))
    await ask('uncertainty resolve',{id:u.id,to:ts+'#reserve',rationale:'The default invokes this implementation.'})
    assert.equal((await effects('submit')).counts.assumptions,0)
    assert.deepEqual(await writes('submit'),['second'])
    assert.deepEqual(await writes('other'),['first','second'])
    assert(!(await model()).diagnostics.some(d=>d.rule==='ENTRY_SCOPE'))
    put({[ts]:controlled.replace('hook(cb,42)','hook(cb)')})
    const changed = await ask('sync')
    assert.deepEqual(changed.stale,[u.id])
    assert.deepEqual(await writes('submit'),['second'])
    assert.equal((await effects('submit')).complete,false)
    const next = await model()
    assert.equal(next.verdict,'blocked')
    assert.deepEqual(next.uncertainties.find(x=>x.id===u.id).entities,['red'])
    assert.equal((await ask('sync',{full:true})).factsSha,changed.factsSha)
    assert.deepEqual(await model(),next)
  }))
