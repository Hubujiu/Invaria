import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {load,offline} from '../eval/browser.mjs'
import {fixture,repo} from './helpers.mjs'

const modules = {ledger:'src/store.ts',client:'src/client.ts',other:'src/other.ts'}
const files = {
  [modules.ledger]:`export const rows=new Map(), queue=new Map()
export function save(){ rows.clear() }
export function submit(){ queue.clear() }
export function inspect(){}
export function hidden(){}
export function internal(){}`,
  [modules.client]:`import {inspect,hidden} from './store'
import * as api from './store'
export function use(){ inspect(); hidden(); api.internal() }`,
  [modules.other]:'export const entries=new Map(); export function empty(){entries.clear()}'
}
const aMissing = {owner:'ledger',binding:'ledger#missing',public:['inspect']}
const records = {owner:'ledger',binding:'ledger#rows',public:['save']}
const tasks = {owner:'ledger',binding:'ledger#queue',public:['submit']}
const unrelated = {owner:'other',binding:'other#entries',public:['empty']}
const rule = 'PRIVATE_ENTRY'
const client = root=>(cmd,args={})=>bus.dispatch(cmd,args,{root})

test('owner entry diagnostics preserve declared public names and never pick an invalid binding',()=>
  fixture(files,async root=>{
    const run = client(root)
    await run('sync')
    let prior
    for (const entities of [{aMissing,tasks,records},{records,tasks,aMissing},{aMissing}]) {
      await run('policy import',{policy:{modules,entities:{...entities,unrelated}}})
      const {model} = await run('model')
      const {items} = await run('findings',{rule})
      assert.equal(items.length,2)
      assert(items.some(d=>d.message.endsWith('#hidden')))
      assert(items.some(d=>d.message.endsWith('#internal')))
      assert(items.every(d=>d.owner==='ledger' && d.entity===(entities.records ? 'records' : undefined)))
      assert.equal((await run('findings',{rule,entity:'unrelated'})).total,0)
      assert.equal((await run('findings',{rule,entity:'unknown'})).total,0)
      for (const entity of Object.keys(entities)) {
        const proof = model.reasoning.rules.find(r=>r.entity===entity && r.rule===rule)
        assert.equal(proof.truth,'false')
        assert.deepEqual((await run('findings',{entity,rule})).items,items)
        assert.deepEqual(proof.findings,items.map(d=>d.id))
      }
      if (entities.records) {
        if (prior) assert.deepEqual(items,prior)
        prior = items
      }
      await run('sync',{full:true})
      assert.deepEqual((await run('findings',{rule})).items,items)
    }
  }))

test('CLI owner findings agree with the exported offline rules and show each violation once',()=>
  fixture(files,async root=>{
    const run = client(root)
    await run('sync')
    await run('policy import',{policy:{modules,entities:{aMissing,tasks,records,unrelated}}})
    const {items} = JSON.parse(execFileSync(process.execPath,[join(repo,'compiler/cli.mjs'),'findings',
      '--root',root,'--entity','tasks','--rule',rule]))
    assert.equal(items.length,2)
    const {artifacts:[file]} = await run('render',{out:'map.html'})
    await offline(async page=>{
      const {projections:[p]} = await load(page,readFileSync(file,'utf8'))
      assert.deepEqual(p.diagnostics.filter(d=>d.rule===rule),items)
      await page.locator('[data-tab="rules"]').click()
      for (const d of items) {
        const item = page.locator('[data-finding="'+d.id+'"]')
        assert.equal(await item.count(),1)
        assert((await item.innerText()).includes(d.message))
      }
    })
  }))
