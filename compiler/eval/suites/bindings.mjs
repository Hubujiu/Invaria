import assert from 'node:assert/strict'
import { bus } from '../../commands/index.mjs'
import { fixture } from '../../test/helpers.mjs'
import { equivalent } from '../guards.mjs'

const run = root => (op,input={})=>bus.dispatch(op,input,{root})
async function snapshot(request) {
  const sync = await request('sync')
  const {facts} = await request('facts')
  assert.deepEqual(facts.parseErrors,[])
  assert.equal(sync.factsSha,(await request('sync',{full:true})).factsSha)
  equivalent(facts,(await request('facts')).facts,'alias snapshot')
  return facts
}
const behavior = facts=>facts.uncertainties.map(u=>[u.site.file,u.site.line,u.kind])

export const cases = {
  'source-coordinates':()=>fixture({
    'src/例子.py':"def task(cb):\r    text='💡'; cb()\r",
    'src/task.ts':"export function task(cb:()=>void){\u2028  const text='💡'; cb()\u2029}",
    'src/view.js':"export function task(cb){\r\n  const text='💡'; cb()\r\n}"
  },async root=>{
    const api = run(root)
    const facts = await snapshot(api)
    const actual = {}
    assert.equal(facts.uncertainties.length,3)
    for (const {site,id} of facts.uncertainties) {
      const {file,line,column} = site
      const {source} = await api('read',{file,line})
      assert.equal(source.slice(column-1,column+3),'cb()')
      assert.equal((await api('search',{query:'cb()'})).items.find(i=>i.file===file).column,column)
      assert((await api('uncertainty inspect',{id})).code.source.includes('💡'))
      actual[file]=[line,column]
    }
    return {actual}
  }),
  'commonjs-factories':()=>fixture({
    'src/handler.cjs':'module.exports = function make(){ return () => true }',
    'src/data.js':'exports.write = () => true',
    'src/entry.cjs':"const make = require('./handler.cjs')\nconst {write} = require('./data.js')\nconst handler = make()\nwrite()\nhandler()",
    'src/python.py':'def make(): return lambda: None\ndef f():\n    cb = make()\n    cb()'
  },async (root,put)=>{
    const api = run(root)
    const facts = await snapshot(api)
    assert.deepEqual(facts.calls.map(c=>[c.file,c.line]),[['src/entry.cjs',3],['src/entry.cjs',4],['src/python.py',3]])
    assert.equal(facts.calls[1].to,facts.exports['src/data.js#write'])
    assert.deepEqual(behavior(facts),[['src/entry.cjs',5,'dynamic-dispatch'],['src/python.py',4,'dynamic-dispatch']])
    put({'src/data.js':'exports.write = () => true\nexports.write = other'})
    const changed = await snapshot(api)
    assert(!changed.calls.some(c=>c.file==='src/entry.cjs' && c.line===4))
    assert(changed.uncertainties.some(u=>u.site.file==='src/entry.cjs' && u.kind==='ambiguous-link'))
    return {actual:behavior(changed)}
  }),
  'source-reexports':()=>fixture({
    'src/core.ts':'export function save(){}\nexport const cache = new Map()',
    'src/barrel.ts':"export * from './core'\nexport {save as write} from './core'\nexport * from './reexport'",
    'src/reexport.ts':"import {write as work} from './barrel'\nexport {work as job}\nexport * from './barrel'",
    'src/app.ts':"import {job} from './reexport'\nimport * as api from './barrel'\nexport function run(fn){job(); api.cache.set('a',1); fn(api.save); fn(api.cache)}"
  },async (root,put)=>{
    const api = run(root)
    const before = await snapshot(api)
    assert.equal(before.calls.length,1)
    assert.equal(before.calls[0].to,'src/core.ts#save')
    assert.equal(before.accesses[0].binding,'src/core.ts#cache')
    assert.equal(before.references[0].to,'src/core.ts#save')
    assert(before.uncertainties.some(u=>u.kind==='callback-escape'))
    assert(before.uncertainties.some(u=>u.kind==='mutable-alias'))
    put({'src/reexport.ts':"export * from './core'\nexport * from './extra'",
      'src/extra.ts':'export function save(){}',
      'src/app.ts':"import {save} from './reexport'\nexport function run(){ save() }"})
    const overlap = await snapshot(api)
    assert(!overlap.calls.length)
    const hit = overlap.uncertainties.find(u=>u.kind==='ambiguous-link' && u.site.file==='src/app.ts')
    assert.equal(hit.evidence.candidates.length,2)
    put({'src/extra.ts':null})
    const changed = await snapshot(api)
    assert.equal(changed.calls[0].to,'src/core.ts#save')
    return {actual:{calls:before.calls.length,open:behavior(before),candidates:hit.evidence.candidates.length}}
  }),
  'ecmascript-rebinding':()=>fixture({
    'src/core.ts':'export let action = () => 1\nfunction local(){}\nlocal = pick();\nlocal();',
    'src/app.ts':"import {action} from './core'; action()",
    'src/multi.ts':'function a(){}\nfunction b(){}\nexport function choose(flag:boolean){ const op=flag?a:b; op() }'
  },async root=>{
    const facts = await snapshot(run(root))
    assert.deepEqual(facts.calls,[])
    assert(facts.uncertainties.some(u=>u.site.file==='src/core.ts'&&u.site.line===4))
    assert(facts.uncertainties.some(u=>u.site.file==='src/app.ts'&&u.kind==='ambiguous-link'))
    const choice = facts.uncertainties.find(u=>u.site.file==='src/multi.ts')
    assert.deepEqual(choice.evidence.candidates.map(c=>c.name),['a','b'])
    assert.equal(choice.evidence.candidateSetClosed,true)
    return {actual:behavior(facts),regression:'false-certainty'}
  }),
  'python-rebinding':()=>fixture({
    'src/lib.py':'def run(): pass\n@decorate\ndef magic(): pass\ncache = {}\n',
    'src/pkg/__init__.py':'from lib import run as job',
    'src/app.py':'from pkg import job\nfrom lib import magic, cache\ndef caller(register):\n    register(job)\n    register(cache)\n    magic()\n    job()\n    cb = job\n    if register:\n        cb = register\n    cb()\n    return [job() for job in []]'
  },async root=>{
    const facts = await snapshot(run(root))
    assert.deepEqual(facts.calls.map(c=>[c.line,c.to]),[[7,'src/lib.py#run']])
    assert.deepEqual(facts.references.map(c=>[c.line,c.to]),[[4,'src/lib.py#run']])
    assert.deepEqual(facts.accesses,[])
    for (const [line,kind] of [[4,'callback-escape'],[5,'mutable-alias'],[6,'ambiguous-link'],[11,'dynamic-dispatch'],[12,'dynamic-dispatch']])
      assert(facts.uncertainties.some(u=>u.site.line===line && u.kind===kind),kind)
    return {actual:behavior(facts),regression:'false-certainty'}
  }),
  'query-builders':()=>fixture({
    'src/schema.sql':'CREATE TABLE people(id INT)',
    'src/client.ts':"import {Kysely,SqliteDialect} from 'kysely'\nimport {DatabaseSync} from 'node:sqlite'\nconst db=new Kysely({dialect:new SqliteDialect({database:new DatabaseSync('x.db')})})\nexport async function save(){ await db.updateTable('people').set({id:4}).execute() }",
    'src/other.ts':"import knex from 'knex'\nconst db=knex({client:'sqlite3',connection:{filename:'x.db'}})\nexport async function run(){ await db('people').where('id',4).update({id:1}) }",
    'src/untrusted.ts':"import {Kysely} from 'kysely'\nimport {SqliteDialect} from 'some-other-provider'\nimport {DatabaseSync} from 'node:sqlite'\nconst db=new Kysely({dialect:new SqliteDialect({database:new DatabaseSync('x.db')})})\nexport async function save(){ await db.updateTable('people').set({id:4}).execute() }"
  },async root=>{
    const {accesses,uncertainties} = await snapshot(run(root))
    assert.deepEqual(accesses.map(a=>[a.file,a.kind]),[['src/client.ts','write'],['src/other.ts','write']])
    assert(accesses.every(a=>a.binding==='src/schema.sql#people'))
    assert(uncertainties.some(u=>u.kind==='unbound-client' && u.site.file==='src/untrusted.ts'))
    return {actual:accesses.map(a=>a.file)}
  }),
  'injected-builders':()=>fixture({
    'src/schema.sql':'CREATE TABLE entries(id INT)',
    'src/query.ts':[
      'export async function run(client:any, key:string) {',
      "  await client('entries').delete()",
      "  const q = client.table('entries').where('id',1)",
      '  await q[key]()',
      '  await Reflect.apply(Reflect.get(q,key),q,[])',
      "  await q.select('id')",
      "  client.delete('entries')",
      '}'
    ].join('\n')
  },async root=>{
    const facts = await snapshot(run(root))
    assert.deepEqual(facts.accesses,[])
    const open = facts.uncertainties.filter(u=>u.kind==='unbound-client')
    assert.deepEqual(open.map(u=>u.site.line),[2,4,5])
    assert(open.every(u=>u.subject.resourceName==='entries'))
    return {actual:behavior(facts),regression:'missed-uncertainty'}
  }),
  'unbound-scope':()=>fixture({
    'invaria.json':{modules:{local:'src/local',db:'src/db',app:'src/app'},
      entities:{people:{binding:'db#people',owner:'db',public:['save']},items:{binding:'local#cache',owner:'local',public:['set']}}},
    'src/local/lib.ts':'export const cache = new Map()\nexport function set(){ cache.set("x",1) }',
    'src/db/schema.sql':'CREATE TABLE people(id INT)',
    'src/db/write.py':'import sqlite3\ndef save():\n    db=sqlite3.connect("x.db")\n    db.execute("DELETE FROM people")',
    'src/app/db.py':'import sqlite3\ndef altered(test,other):\n    db=sqlite3.connect("d.db")\n    if test: db=other\n    db.execute("DELETE FROM people")',
    'src/app/helper.ts':"export function f(obj:any){obj.run()}\nexport function q(db:any){ db.execute('DELETE FROM cache') }"
  },async root=>{
    const api = run(root)
    await api('sync',{initFromRepo:true})
    const {model} = await api('model')
    assert(!model.accesses.some(a=>a.file.startsWith('src/app/')))
    const unknown = model.uncertainties.filter(u=>u.kind==='unbound-client')
    assert.equal(unknown.length,2)
    assert.equal(unknown[0].action,'block')
    assert.deepEqual(unknown[0].entities,['people'])
    assert.equal(unknown[1].action,'warn')
    assert.deepEqual(unknown[1].entities,[])
    return {actual:unknown.map(u=>[u.site.file,u.scope])}
  })
}
