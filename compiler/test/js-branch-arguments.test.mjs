import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {hash} from '../core/util.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/lib.ts', entry = 'src/use.js'
const setup = (files,check)=>()=>fixture(files,async(root,put)=>{
  const ask = (op,args={})=>bus.dispatch(op,args,{root,actor:'human'})
  const effects = (start,view='confirmed')=>ask('effects',{start,view,kind:'write'})
  const writes = async(start,view)=>(await effects(start,view)).items.map(i=>i.binding.split('#')[1]).sort()
  await ask('sync',files['invaria.json'] ? {initFromRepo:true} : {})
  const {facts} = await ask('facts')
  assert.deepEqual(facts.parseErrors,[])
  await check({facts,ask,put,effects,writes})
})

const source = `const open = new Map(), closed = new Map()
export function route(this:void, unrelated:boolean, mode:string) {
  const marker='💡'; if ('publish' !== mode) { closed.set(0,1); return }
  open.set(0,1)
}
export function relay(input:string){const copy=input; route(true,copy)}`
const caller = `import {forward} from './exports.js'
const key='pub\\u006cish'
export function publish(){forward(key)}
export function reject(){forward('discard')}
export function dynamic(value){forward(value)}
export function both(){forward(key);forward('discard')}`

test('TS branch ranges follow runtime argument positions through re-exports and lexical aliases',setup({
  [file]:source, 'src/exports.js':"export {relay as forward} from './lib'", [entry]:caller
},async({facts,ask,put,effects,writes})=>{
  const {guards,actuals} = facts.branches
  assert.deepEqual((await ask('projection')).projection.branches,facts.branches)
  assert.equal(guards.length,2)
  for (const row of guards) {
    assert.equal(row.index,1)
    assert.equal(row.literal,hash('s:publish'))
    assert.equal(row.end,row.line)
    assert.equal(source.split('\n')[row.line-1].slice(row.column-1,row.endColumn-1),
      row.when ? 'open.set(0,1)' : '{ closed.set(0,1); return }')
  }
  assert(!JSON.stringify(facts.branches).includes('discard'))
  assert.equal(actuals.find(a=>a.to===file+'#route').sourceIndex,0)
  assert.equal(actuals.find(a=>a.from===entry+'#publish').literal,hash('s:publish'))
  assert.deepEqual(await writes('publish'),['open'])
  assert.deepEqual(await writes('reject'),['closed'])
  for (const start of ['both','relay','dynamic']) assert.deepEqual(await writes(start),['closed','open'])
  assert((await effects('publish')).items[0].path.at(-1).conditions[0].known)
  assert(!(await effects('relay')).items[0].path.at(-1).conditions[0].known)
  put({[file]:source.replace('!==','===')})
  const edit = await ask('sync')
  assert.deepEqual(await writes('publish'),['closed'])
  assert.deepEqual(await writes('reject'),['open'])
  assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
}))

test('JS switch labels preserve fallthrough, default and typed literal equality',setup({
  [entry]:`const a=new Map(), b=new Map(), c=new Map()
    function route(code){
      switch(code){
        case -2:a.set(1,1);break
        case false:b.set(2,2);break
        default:c.set(3,3)
      }
    }
    function signed(){route(-0x2)}
    function flag(){route(false)}
    function string(){route('false')}
    function shared(code){
      switch(code){
        case 'one':a.set(1,1)
        case 'two':b.set(2,2);break
        default:c.set(3,3)
      }
    }
    function fall(){shared('one')}
    function jump(){shared('two')}
    function choose(flag){return !(false===flag)?a.set(1,1):b.set(1,1)}
    function selected(){choose(false)}`
},async({facts,writes})=>{
  assert(facts.branches.guards.some(g=>g.literal===hash('i:-2')))
  assert(facts.branches.guards.some(g=>g.literal===hash('b:false')))
  for (const [start,expected] of Object.entries({
    signed:['a'],flag:['b'],string:['c'],fall:['a','b'],jump:['b'],selected:['b'],route:['a','b','c']
  })) assert.deepEqual(await writes(start),expected,start)
}))

test('argument mutation, shadowing, coercion and indirect input prevent JS branch exclusions',setup({
  [entry]:`const log=new Map()
    function route(mode){if(mode==='save')log.set(0,1)}
    function assigned(mode){mode='save'; if(mode==='save')log.set(1,1)}
    function destructured(mode){({mode}=source); if(mode==='save')log.set(2,2)}
    function closure(mode){function change(){mode='save'}change();if(mode==='save')log.set(3,3)}
    function hidden(mode){{const mode=retrieve();if(mode==='save')log.set(4,4)}}
    function indirect(mode){arguments[0]='save'; if(mode==='save')log.set(5,5)}
    function opaque(mode){const call=()=>eval("mode='save'"); call(); if(mode==='save')log.set(6,6)}
    function loose(mode){if(mode==1)log.set(7,7)}
    function rest(...mode){if(mode==='save')log.set(8,8)}
    function fallback(mode='save'){if(mode==='save')log.set(9,9)}
    function duplicate(mode,mode){if(mode==='save')log.set(10,10)}
    function mutation(mode){mode='save';route(mode)}
    function viaArguments(mode){const args=arguments;args[0]='save';route(mode)}
    function viaPattern(mode){[mode]=input;route(mode)}
    function viaDefault(mode='save'){route(mode)}
    function spread(mode){route(...[mode])}
    function inspect(){
      route('ignore'); assigned('ignore');destructured('ignore');closure('ignore');hidden('ignore')
      indirect('ignore');opaque('ignore');loose('1');rest('ignore');fallback('ignore');duplicate('ignore','save')
    }
    function viaChange(){mutation('ignore');viaArguments('ignore');viaPattern('ignore');viaDefault('ignore')}
    function viaSpread(){spread('ignore')}`
},async({facts,writes})=>{
  assert.deepEqual(facts.branches.guards.map(g=>g.from),[entry+'#route'])
  assert.deepEqual(facts.branches.actuals.map(a=>a.from),[entry+'#inspect'])
  for (const name of ['inspect','viaChange','viaSpread']) assert.deepEqual(await writes(name),['log'])
}))

const router = `const active=new Map(), inactive=new Map()
    class Router {
      #send(key:string){if(key==='on')active.set(0,1);else inactive.set(0,1)}
      callPrivate(){this.#send('off')}
      send(key:string){if(key==='on')active.set(0,1);else inactive.set(0,1)}
      callPublic(){this.send('off')}
    }`
test('only a branded method invocation binds the argument of a candidate, including after review',setup({
  [file]:router
},async({facts,ask,put,writes})=>{
  const [site] = facts.branches.actuals
  assert.equal(facts.branches.actuals.length,1)
  assert(site.uncertaintyId)
  assert.deepEqual(await writes('callPrivate'),[])
  assert.deepEqual(await writes('callPrivate','possible'),['inactive'])
  assert.deepEqual(await writes('callPublic','possible'),['active','inactive'])
  await ask('uncertainty resolve',{id:site.uncertaintyId,to:site.to,rationale:'Review the local private invocation.'})
  assert.deepEqual(await writes('callPrivate'),['inactive'])
  put({[file]:router.replace("#send('off')","#send('on')")})
  const edit = await ask('sync')
  assert(edit.stale.includes(site.uncertaintyId) || edit.archived.includes(site.uncertaintyId))
  assert.deepEqual(await writes('callPrivate'),[])
  assert.deepEqual(await writes('callPrivate','possible'),['active'])
  assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
}))

test('only the returned invocation supplies literal inputs to a deferred body',setup({
  [entry]:`const red=new Map(),blue=new Map()
    function* first(){red.set(1,1);yield 1}
    function* second(){blue.set(2,2);yield 2}
    function choose(mode){if(mode==='one')return first();return second()}
    function result(){choose('one');return choose('two')}
    function next(value){return choose(value)}`
},async({writes})=>{
  assert.deepEqual(await writes('result'),[])
  assert.deepEqual(await writes('result','deferred'),['blue'])
  assert.deepEqual(await writes('next','deferred'),['blue','red'])
}))

const control = `export const data=new Map(), queue=new Map()
function change(){data.clear()}
function perform(command:string){
  if(command==='save')change()
  else queue.clear()
}
export function save(){perform('save')}
export function notify(){perform('notify')}`

test('entry rules and capability summaries agree on skipped branches and a second reachable write',setup({
  'invaria.json':{modules:{core:'src'},entities:{
    data:{owner:'core',binding:'core#data',public:['save']},
    queue:{owner:'core',binding:'core#queue',public:['notify']}
  }},
  [file]:control
},async({ask,put,writes})=>{
  async function check(duplicate) {
    const {model} = await ask('model')
    const {projection} = await ask('projection')
    const rule = model.reasoning.rules.find(r=>r.rule==='ENTRY_SCOPE' && r.entity==='data')
    assert.deepEqual([rule.truth,rule.staticTruth],duplicate ? ['false','false'] : ['true','true'])
    const findings = model.diagnostics.filter(d=>d.rule==='ENTRY_SCOPE')
    assert.deepEqual(findings.map(d=>d.entity),duplicate ? ['data'] : [])
    const expected = duplicate ? ['data','queue'] : ['queue']
    for (const [name,names] of [['save',['data']],['notify',expected]]) {
      const cap = projection.capabilities.find(c=>c.id===file+'#'+name)
      assert.deepEqual(cap.effects.map(i=>projection.accesses[i].binding.split('#')[1]).sort(),names)
      assert.equal(cap.calls.some(i=>projection.calls[i].to===file+'#change'),names.includes('data'))
      assert.deepEqual(await writes(name),names)
    }
    if (duplicate) {
      const start = model.calls[findings[0].path.calls[0]]
      const calls = model.calls.filter(c=>c.from===file+'#notify')
      assert.equal(start.column,Math.max(...calls.map(c=>c.column)))
    }
  }
  await check(false)
  put({[file]:control.replace("perform('notify')","perform('notify');perform('save')")})
  const edit = await ask('sync')
  await check(true)
  assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
  await check(true)
}))
