import { equivalent,pruned } from '../guards.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fixture } from '../../test/helpers.mjs'
import { bus } from '../../commands/index.mjs'
import { digest, ensure } from '../../core/util.mjs'

// The 0.7.0 receipt covers all fields that existed at that release. Keep
// it comparable byte-for-byte across the additive schema change, and record
// the full, unprojected facts for the same edits in two independent cases.
// The actual differential oracle below always compares the complete views.
function release070(builds) {
  const prior = structuredClone(builds)
  for (const facts of prior) {
    for (const symbol of facts.symbols) delete symbol.astDigest
    for (const u of facts.uncertainties) {
      delete u.astDigest
      delete u.dependencyDigest
      delete u.evidence.expansionDigest
    }
    for (const edge of [...facts.calls,...facts.accesses,...facts.references]) delete edge.proof?.expansionDigest
  }
  return digest(prior)
}

function harness(root,receipt) {
  const run = (cmd,args = {}) => bus.dispatch(cmd,args,{root})
  async function capture(view) {
    const { variants } = await run('status')
    return Promise.all(variants.map(async variant => (await run(view,{variant}))[view]))
  }
  async function compare(name,command='sync',args = {}) {
    const result = await run(command,args)
    const first = await capture('facts'), model = await capture('model')
    const full = await run('sync',{full:true})
    ensure(result.factsSha === full.factsSha && digest(first) === result.factsSha,'incremental-drift',name)
    equivalent(first,await capture('facts'),name+' facts')
    equivalent(model,await capture('model'),name+' model')
    return { result,stats:result.builds[0].stats,facts:first[0],sha:receipt ? receipt(first) : result.factsSha }
  }
  return {run,compare}
}

const normal = {
  'src/lib/export.ts':'export function run(x: number): number { return x + 1 }',
  'src/app/app.ts':'import {run} from "../lib/export"\nexport function main(){return run(1)}',
  'src/app/start.ts':'import {main} from "./app"\nexport function start(){return main()}'
}
export const cases = {
  'import-shadowing':()=>fixture({
    'src/pkg/sub.py':'def run(): pass','src/main.py':'from pkg.sub import run\nrun()',
    'src/db.py':"import sqlite3\ndef erase():\n    db=sqlite3.connect('a.db')\n    db.execute('DELETE FROM accounts')",
    'src/schema.sql':'CREATE TABLE accounts(id INT)','lib/aux.py':'x = 1'
  },async (root,put)=>{
    const {run,compare} = harness(root)
    const original = await run('sync',{src:'src,lib'})
    const {facts:before} = await run('facts')
    assert.equal(before.calls.length,1)
    assert.equal(before.accesses.length,1)
    const actual = {}
    for (const [file,consumer] of [['src/pkg.py','src/main.py'],['lib/pkg/another.py','src/main.py'],['src/sqlite3.py','src/db.py']]) {
      put({[file]:'value = 1'})
      const {facts,stats} = await compare('shadowed import '+file)
      assert(facts.uncertainties.some(u=>u.kind==='ambiguous-link' && u.site.file===consumer))
      assert(![...facts.calls,...facts.accesses].some(e=>e.file===consumer))
      assert(stats.parsed.includes(consumer))
      actual[file] = stats.parsed
      put({[file]:null})
      assert.equal((await compare('restored import '+file)).sha,original.factsSha)
    }
    return {actual,regression:'incremental-drift'}
  }),
  'edit-matrix':()=>editMatrix(release070),
  'edit-fingerprints':()=>editMatrix(),
  'early-cutoff':() => fixture({...normal,...Object.fromEntries(Array.from({length:240},(_,i) =>
    ['src/extra/'+i+'.ts','export function f'+i+'(){ return '+i+' }']))},async (root,put) => {
    const {run,compare} = harness(root)
    const file = 'src/lib/export.ts'
    const start = performance.now()
    await run('sync')
    const coldMs = performance.now()-start
    const none = (await run('sync')).builds[0].stats
    assert(!none.parsedFiles && !none.liftedFiles && !none.linkedKeys)
    put({[file]:normal[file].replace('x + 1','x + 2')})
    const editStart = performance.now()
    const body = (await run('sync')).builds[0].stats
    const editMs = performance.now()-editStart
    pruned(body,file)
    put({[file]:normal[file].replace('x: number','x: number, y?: number')})
    const {stats} = await compare('export change')
    assert.deepEqual(stats.parsed,[file,'src/app/app.ts'])
    assert.deepEqual(stats.linked.map(r=>r.key),['source:'+file+'#run'])
    return {actual:{files:243,body:body.parsed,signature:stats.parsed,linked:stats.linkedKeys},metrics:{coldMs,editMs}}
  }),
  'link-keys':() => fixture({'src/types.sql':'CREATE TABLE a(id INT); CREATE TABLE b(id INT);',
    'src/use.sql':'SELECT * FROM a; SELECT * FROM b;'},async (root,put) => {
    const {run,compare} = harness(root)
    await run('sync')
    put({'src/types.sql':'CREATE TABLE x(id INT); CREATE TABLE b(id INT);'})
    const {stats,facts} = await compare('local link')
    assert.deepEqual(stats.linked.map(r=>r.key),['sql:a'])
    assert.deepEqual(facts.accesses.map(a=>a.binding),['src/types.sql#b'])
    put({'src/use.sql':null})
    assert.deepEqual((await compare('remove key')).facts.accesses,[])
  }),
  'variants':()=>variantEdits(release070),
  'variant-fingerprints':()=>variantEdits()
}

async function editMatrix(receipt) {
  const actual = {}
  await fixture(normal,async (root,put) => {
    const {run,compare} = harness(root,receipt)
    await run('sync')
    const file = 'src/lib/export.ts'
    const edits = [
      ['body',{[file]:normal[file].replace('+ 1','+ 2')}],
      ['signature',{[file]:normal[file].replace('x: number','x: number, y?: number')}],
      ['add',{'src/app/new.ts':'import {main} from "./app"; main()'}],
      ['remove',{[file]:null}],
      ['rename',{'src/lib/revised.ts':normal[file],'src/app/app.ts':normal['src/app/app.ts'].replace('/export','/revised')}],
      ['concurrent',Object.fromEntries(Array.from({length:26},(_,i) => ['src/lib/b'+i+'.ts',
        'import {main} from "../app/app"; export const f'+i+'=()=>main()']))]
    ]
    for (const [name,changes] of edits) {
      put(changes)
      const {facts,sha} = await compare(name)
      if (name === 'remove') assert(facts.uncertainties.some(u => u.kind === 'ambiguous-link'))
      else assert(!facts.uncertainties.length)
      actual[name] = sha
    }
  })
  await fixture('polyglot/interop',async (root,put) => {
    const {run,compare} = harness(root,receipt)
    await run('sync')
    const file = 'src/inventory/api.cpp'
    const body = fs.readFileSync(path.join(root,file),'utf8')
    put({[file]:body.replace('int Reserve','long Reserve')})
    const {stats,facts,sha} = await compare('abi')
    assert(stats.linked.some(i => i.key==='abi:Reserve'))
    assert(facts.uncertainties.some(u => u.layer === 'linker' && u.kind === 'ambiguous-link'))
    assert(!facts.calls.some(c => c.to.endsWith('#Reserve')))
    actual.abi = sha
  })
  await fixture({'src/db/t.sql':'CREATE TABLE t(id INT);','src/app/db.py':
    'import sqlite3\ndef f():\n    db=sqlite3.connect("a.db")\n    db.execute("DELETE FROM t")\n'},async (root,put) => {
    const {run,compare} = harness(root,receipt)
    await run('sync')
    assert.equal((await run('facts')).facts.accesses.length,1)
    put({'src/db/t.sql':'CREATE TABLE renamed(id INT);'})
    const {stats,sha,facts} = await compare('ddl')
    assert.deepEqual(stats.linked.map(r => r.key),['sql:t'])
    assert(facts.uncertainties.some(u => u.kind==='ambiguous-link'))
    actual.ddl = sha
    for (const action of ['disable','enable']) {
      const step = await compare(action,'plugin '+action,{id:'fw-py-sqlite'})
      assert.equal(step.stats.parsedFiles,0)
      actual[action] = step.sha
    }
    assert.equal(actual.enable,actual.ddl)
  })
  return {actual,regression:'incremental-drift'}
}

const variantEdits = receipt => fixture('boundaries/native',async (root,put) => {
  const {run,compare} = harness(root,receipt)
  const profile = 'invaria.analysis.json'
  const config = JSON.parse(fs.readFileSync(path.join(root,profile),'utf8'))
  const single = structuredClone(config)
  delete single.clang.variants
  delete single.rust.variants
  put({[profile]:single})
  await run('sync')
  put({[profile]:config})
  const a = await compare('variant-added')
  assert.equal(a.result.builds[0].stats.parsedFiles,0)
  assert(a.result.builds[1].stats.parsedFiles>0)
  const {facts} = await run('facts',{variant:'fast'})
  assert(facts.accesses.some(a => a.proof?.detail==='DEBIT'))
  assert(facts.uncertainties.some(u => u.kind==='macro-boundary'))
  assert.notDeepEqual(facts.skipped,a.facts.skipped)
  put({[profile]:single})
  const b = await compare('variant-removed')
  assert.deepEqual((await run('status')).variants,['default'])
  await assert.rejects(run('facts',{variant:'fast'}),{code:'NO_GENERATION'})
  return {actual:{added:a.sha,removed:b.sha},regression:'incremental-drift'}
})
