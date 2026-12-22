import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import { createBus,defineCommand } from '../../core/command.mjs'
import { defineOp } from '../../core/op.mjs'
import { record } from '../../core/schema.mjs'
import * as fc from 'fast-check'
import { bus } from '../../commands/index.mjs'
import { transaction } from '../../core/store.mjs'
import { digest, ensure, hash } from '../../core/util.mjs'
import { WorkerPool } from '../../plugins/worker.mjs'
import { fixture } from '../../test/helpers.mjs'
import { warehouse } from '../corpus.mjs'
import { equivalent } from '../guards.mjs'

const client = 'src/client/main.ts', lib = 'src/lib/a.ts', moved = 'src/lib/b.ts'
const profile = 'invaria.analysis.json'
const source = (name='a',n=0) => "import {fn} from '../lib/"+name+"'\nexport function run(cb:any){return cb(fn("+n+"))}"
const initial = {[client]:source(),[lib]:'export function fn(x:number):number{return x}'}
const actions = ['body','signature','rename','remove','restore','client','trivia','syntax','plugin','plugin',
  'decision','decision','undo','variant','rule','fault','fault','alias']
const step = fc.record({action:fc.constantFrom(...actions),value:fc.integer({min:0,max:9})})
const seed = 0x703
const sequence = fc.array(step,{minLength:2,maxLength:12})
const state = read => ({policy:read.policy(),plugins:read.plugins(),resolutions:read.resolutions()})
const views = read => read.variants().map(variant=>['facts','model','projection'].map(k=>read.view(k,variant)))
const inspect = (root,fn) => transaction(root,'read',({read})=>fn(read))
const committed = root=>inspect(root,read=>digest({
  // No other connection or writer is active on this private fixture.
  // Include the checkpointed database to cover indexes and archived rows.
  database:hash(fs.readFileSync(path.join(root,'.invaria','state.sqlite'))),
  ...state(read),latest:read.latest(),sources:read.sources(),profile:read.profile(),log:read.operations({limit:100}),
  views:views(read),history:read.variants().flatMap(v=>read.view('facts',v).uncertainties.map(u=>read.history(u.id))),
  cache:read.variants().map(v=>[read.durability(v),...['lang_facts','framework_facts','linked_facts','settings_facts']
    .map(k=>[read.cache(k,v),read.readers(v,k)])])
}))

// Use real pipeline stages with an exception at a randomized boundary. Keep
// injection in this test bus only. Production commands expose no fault knobs.
const abort = defineOp({id:'test.abort',mode:'read',inputSchema:record,outputSchema:record,
  execute(){ throw Error('injected fault') }})
function failing(name,after) {
  const spec = bus.lookup(name)
  const end = spec.steps.findIndex(op=>op.id===after)
  assert(end>=0)
  const steps = [...spec.steps.slice(0,end+1),abort]
  const fault = createBus([defineCommand({...spec,steps})])
  return root=>assert.rejects(fault.dispatch(name,{},{root}),/injected fault/)
}
const failures = [
  failing('sync','l2.commitFacts'),
  failing('sync','uncertainty.revalidateStale'),
  failing('sync','generation.commit'),
  root=>assert.rejects(bus.dispatch('check',{out:'.invaria/blocked.json'},{root}),{code:'INVALID_OUTPUT'})
]

// Each oracle gets a new directory and database, with only the independent
// inputs. Source/plugin edits start with the *previous* decisions, so an
// incremental missed invalidation cannot be hidden by copying its result.
async function compareClean(root,files,prior,where) {
  const expected = await inspect(root,read=>({inputs:state(read),views:views(read)}))
  const {policy,plugins,resolutions} = expected.inputs
  await fixture(files,async clean=>{
    await transaction(clean,'write',({write})=>{
      if (policy) write.setPolicy(policy)
      for (const p of plugins) write.plugin(p.id,p)
      for (const row of prior ?? resolutions) write.resolution(row)
    })
    await bus.dispatch('sync',{full:true},{root:clean})
    const rebuilt = await inspect(clean,read=>({inputs:state(read),views:views(read)}))
    equivalent(expected,rebuilt,where)
  })
}

async function exercise(steps,counters) {
  const files = {...initial}
  await fixture(files,async(root,put)=>{
    const run = (name,args={})=>bus.dispatch(name,args,{root})
    const edit = (file,value)=>{
      if (value===null && !Object.hasOwn(files,file)) return
      if (value===null) delete files[file]
      else files[file] = value
      put({[file]:value})
    }
    let current = lib, enabled = true
    await run('sync')
    for (const [i,{action,value:n}] of steps.entries()) {
      const before = await inspect(root,read=>read.resolutions())
      let command = 'sync', args = {}
      switch (action) {
        case 'body': edit(current,'export function fn(x:number):number{return x+'+n+'}'); break
        case 'signature': edit(current,'export function fn(x:number,y?:string):number{return '+n+'}'); break
        case 'rename': {
          const next = current===lib ? moved : lib
          edit(next,files[current] ?? initial[lib])
          edit(current,null)
          current = next
          if (n%2) edit(client,source(current===lib?'a':'b',n))
          break
        }
        case 'remove': edit(current,null); break
        case 'restore': edit(current,initial[lib]); edit(client,initial[client]); break
        case 'client': edit(client,source(n%2?'a':'b',n)); break
        case 'alias': edit(client,source('a',n).replace('../lib/a','@pkg/a')); break
        case 'trivia': edit(client,'// moved '+n+'\n'+files[client].replace('cb(','cb(  ')); break
        case 'syntax': edit(current,'export function fn( '); break
        case 'variant': edit(profile,n%2 ? {ecmascript:{paths:{'@pkg/*':['src/lib/*']},variants:{alternate:{paths:{}}}}} : null); break
        case 'rule': command='policy set-rule'; args={type:'acyclic',value:n%2===1}; break
        case 'plugin':
          command = enabled ? 'plugin disable':'plugin enable'
          enabled = !enabled
          args = {id:'linker-source'}
          break
        case 'decision': {
          const {model} = await run('model')
          const u = model.uncertainties.find(u=>u.enclosing===client+'#run' && u.kind==='dynamic-dispatch')
          if (!u) break
          const to = current+'#fn'
          const target = (await run('facts')).facts.symbols.some(s=>s.id===to)
          const next = ['dismissed','resolved'].includes(u.status) ? 'reopen' : target && n%2 ? 'resolve':'dismiss'
          command = 'uncertainty '+next
          args = {actor:'ai',id:u.id,rationale:'generated review',...(next==='resolve' && {to})}
          break
        }
        case 'undo': {
          const history = await run('history',{limit:100})
          if (history.items.some(row=>row.reversible && !row.undoneBy)) command='undo'
          break
        }
        case 'fault': {
          const prior = await committed(root)
          put({[client]:source('a',n+20)})
          const index = n%failures.length
          await failures[index](root)
          counters.faults[index]++
          assert.equal(await committed(root),prior,'Failure leaked partially committed state')
          put({[client]:files[client]})
          counters.rollbacks++
          command = null
          break
        }
      }
      if (command) await run(command,args)
      if (command==='undo') enabled = (await run('plugin list')).plugins.find(p=>p.id==='linker-source').enabled
      await compareClean(root,files,command==='sync' || command?.startsWith('plugin ') ? before : undefined,
        'Step '+(i+1)+' '+action)
      counters.steps++
    }
  })
}

export async function properties({runs=200,seed:initialSeed=seed,path}={}) {
  ensure(Number.isSafeInteger(runs) && runs>0 && Number.isSafeInteger(initialSeed),'INVALID_INPUT','Expected runs and seed')
  const counters = {seed:initialSeed,sequences:runs,steps:0,rollbacks:0,faults:failures.map(()=>0)}
  await fc.assert(fc.asyncProperty(sequence,steps=>exercise(steps,counters)),
    {numRuns:runs,seed:initialSeed,...(path && {path})})
  return counters
}

// Keep the incremental and full parser sessions isolated too. This stresses
// process reuse across languages, edits and projects with identical paths.
async function mixed({runs=10,seed:initialSeed=seed,path}={}) {
  ensure(Number.isSafeInteger(runs) && runs>0 && Number.isSafeInteger(initialSeed),'INVALID_INPUT','Expected runs and seed')
  const original = {...warehouse(),
    'src/ledger/events.sql':'create table events(id int);',
    'src/catalog/events.sql':'select * from events;',
    'src/orders/check.py':'import sqlite3\ndef check():\n    db=sqlite3.connect("x.db")\n    db.execute("delete from events")\n'}
  const files = Object.keys(original).filter(f=>f.startsWith('src/')).sort()
  const exported = files.filter(file=>/Reserve|events/.test(original[file]))
  const edit = fc.oneof(
    fc.record({kind:fc.constant('rename'),file:fc.constantFrom(...exported)}),
    fc.record({kind:fc.constantFrom('shift','crlf','restore'),file:fc.constantFrom(...files)}))
  const sequence = fc.array(edit,{minLength:2,maxLength:8})
  const counts = {seed:initialSeed,sequences:runs,files:files.length,steps:0,rename:0,shift:0,crlf:0,restore:0}
  const incremental = new WorkerPool(), reference = new WorkerPool()
  try {
    await fc.assert(fc.asyncProperty(sequence,steps=>fixture(original,async(root,put)=>{
      const sources = {...original}
      const sync = ()=>incremental.run(()=>bus.dispatch('sync',{initFromRepo:true},{root}))
      await sync()
      for (const {file,kind} of steps) {
        const text = original[file]
        sources[file] = kind==='rename' ? text.replaceAll('Reserve','Rebook').replaceAll('events','messages') :
          kind==='shift' ? '\n\n'+text : kind==='crlf' ? text.replace(/\r?\n/g,'\r\n') : text
        put({[file]:sources[file]})
        await sync()
        await reference.run(()=>compareClean(root,sources,[],kind+' '+file))
        counts[kind]++
        counts.steps++
      }
    })),{numRuns:runs,seed:initialSeed,...(path && {path})})
  } finally { incremental.close(); reference.close() }
  return counts
}

export const cases = {
  async 'clean-rebuild'() {
    const actual = await properties()
    assert(actual.steps>=400 && actual.faults.every(n=>n>0))
    return {actual,regression:'incremental-drift'}
  },
  async 'mixed-rebuild'() {
    const actual = await mixed()
    assert(actual.rename && actual.shift && actual.crlf && actual.restore)
    return {actual,regression:'incremental-drift'}
  },
  async 'shrink-counterexample'() {
    // A deliberately faulty predicate must report a short, replayable case.
    const failure = fc.asyncProperty(sequence,async steps=>!steps.some(s=>s.action==='rename'))
    await assert.rejects(fc.assert(failure,{numRuns:100,seed}),error=>
      error.message.includes('Counterexample') && error.message.includes('path:') &&
      (error.message.split('Counterexample:')[1].match(/"action":/g) ?? []).length===2)
  }
}

if (import.meta.main) {
  const {values} = parseArgs({options:{runs:{type:'string'},seed:{type:'string'},path:{type:'string'},mixed:{type:'boolean'}}})
  const run = values.mixed ? mixed : properties
  console.log(await run({runs:values.runs===undefined ? undefined : Number(values.runs),seed:Number(values.seed ?? seed),path:values.path}))
}
