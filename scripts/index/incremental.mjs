// Preserve 0.7's edit distributions, including failed writes. No claim/policy engine is simulated.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { run } from '../../src/index/store.mjs'
import { hash } from '../../src/util.mjs'

const {values:{main}} = parseArgs({options:{main:{type:'string'}}})
assert(main,'Pass --main with the trusted 0.7 checkout and its locked dev dependencies')
const fc = createRequire(resolve(main,'package.json'))('fast-check')
const {fixture} = await import(resolve(main,'compiler/test/helpers.mjs'))
const {warehouse} = await import(resolve(main,'compiler/eval/corpus.mjs'))
const client = 'src/client/main.ts', lib = 'src/lib/a.ts', moved = 'src/lib/b.ts'
const source = (name='a',n=0) => "import {fn} from '../lib/"+name+"'\nexport function run(cb:any){return cb(fn("+n+"))}"
const initial = {[client]:source(),[lib]:'export function fn(x:number):number{return x}'}
const actions = ['body','signature','rename','remove','restore','client','trivia','syntax','plugin','plugin',
  'decision','decision','undo','variant','rule','fault','fault','alias']
const edits = fc.array(fc.record({action:fc.constantFrom(...actions),value:fc.integer({min:0,max:9})}),{minLength:2,maxLength:12})
const original = {...warehouse(),'src/ledger/events.sql':'create table events(id int);',
  'src/catalog/events.sql':'select * from events;',
  'src/orders/check.py':'import sqlite3\ndef check():\n    db=sqlite3.connect("x.db")\n    db.execute("delete from events")\n'}
const files = Object.keys(original).filter(f=>f.startsWith('src/')).sort()
const exported = files.filter(file=>/Reserve|events/.test(original[file]))
const mixedEdits = fc.array(fc.oneof(
  fc.record({kind:fc.constant('rename'),file:fc.constantFrom(...exported)}),
  fc.record({kind:fc.constantFrom('shift','crlf','restore'),file:fc.constantFrom(...files)})),{minLength:2,maxLength:8})
const tables = ['files','symbols','changes','head']

function state(cache) {
  const db = new DatabaseSync(join(cache,'index.sqlite'),{readOnly:true})
  try {
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined)
    return hash(JSON.stringify(tables.map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY 1,2').all())))
  } finally { db.close() }
}

async function fault(cache,table,sync) {
  const before = state(cache)
  const db = new DatabaseSync(join(cache,'index.sqlite'))
  try {
    db.exec("CREATE TRIGGER injected AFTER INSERT ON "+table+" BEGIN SELECT RAISE(ABORT,'injected'); END")
    await assert.rejects(sync(),/injected/)
  } finally {
    db.exec('DROP TRIGGER injected')
    db.close()
  }
  assert.equal(state(cache),before,'Partial commit after writing '+table)
}

async function sequence(steps,stats,mixed) {
  const contents = {...(mixed ? original : initial)}
  await fixture(contents,async (root,put)=>{
    const cache = root+'-incremental', oracle = root+'-full', config = {}
    let current = lib
    const sync = (full=false)=>run('sync',{root,cache:full ? oracle : cache,full,profile:JSON.stringify(config)})
    async function check(label) {
      const {parsed,...actual} = await sync()
      const {parsed:all,...expected} = await sync(true)
      assert.deepEqual(actual,expected,label)
      assert(parsed <= all)
      assert.equal(state(cache),state(oracle),label)
    }
    function edit(path,text) {
      if (text === null) {
        if (!Object.hasOwn(contents,path)) return
        delete contents[path]
      } else contents[path] = text
      put({[path]:text})
    }
    await check('initial')
    for (const {action,value:n,kind,file} of steps) {
      if (mixed) {
        const text = original[file]
        edit(file,kind === 'rename' ? text.replaceAll('Reserve','Rebook').replaceAll('events','messages') :
          kind === 'shift' ? '\n\n'+text : kind === 'crlf' ? text.replace(/\r?\n/g,'\r\n') : text)
        stats[kind]++
      } else switch (action) {
        case 'body': edit(current,'export function fn(x:number):number{return x+'+n+'}'); break
        case 'signature': edit(current,'export function fn(x:number,y?:string):number{return '+n+'}'); break
        case 'rename': {
          const next = current === lib ? moved : lib
          edit(next,contents[current] ?? initial[lib])
          edit(current,null)
          current = next
          if (n%2) edit(client,source(current === lib ? 'a':'b',n))
          break
        }
        case 'remove': edit(current,null); break
        case 'restore': edit(current,initial[lib]); edit(client,initial[client]); break
        case 'client': edit(client,source(n%2 ? 'a':'b',n)); break
        case 'alias': edit(client,source('a',n).replace('../lib/a','@pkg/a')); break
        case 'trivia': edit(client,'// moved '+n+'\n'+contents[client].replace('cb(','cb(  ')); break
        case 'syntax': edit(current,'export function fn( '); break
        case 'fault': {
          const table = tables[n%tables.length]
          put({[client]:source('a',n+20)})
          await fault(cache,table,sync)
          put({[client]:contents[client]})
          stats.faults[table]++
          stats.rollbacks++
          break
        }
        // Only a caller profile key exists in Phase 1. No decisions, plugins or approvals.
        default: config[action] = n; stats.profileSteps++
      }
      await check(kind ?? action)
      stats.steps++
    }
  },'project')
}

async function replay(seed) {
  const general = {sequences:200,steps:0,rollbacks:0,faults:Object.fromEntries(tables.map(t=>[t,0])),profileSteps:0}
  const mixed = {sequences:10,files:files.length,steps:0,rename:0,shift:0,crlf:0,restore:0}
  for (const [examples,stats] of [[edits,general],[mixedEdits,mixed]]) {
    await fc.assert(fc.asyncProperty(examples,steps=>sequence(steps,stats,stats === mixed)),{seed,numRuns:stats.sequences})
  }
  assert(Object.values(general.faults).every(n=>n>0))
  if (seed === 1795) {
    assert.deepEqual([general.steps,general.rollbacks],[1309,158])
    assert.deepEqual(mixed,{sequences:10,files:53,steps:50,rename:29,shift:9,crlf:6,restore:6})
  }
  console.error(seed,general.steps,general.rollbacks,mixed.steps)
  return {seed,general,mixed}
}

const results = []
for (let seed=1795;seed<=1805;seed++) results.push(await replay(seed))
console.log(JSON.stringify(results,null,2))
