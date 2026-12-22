import assert from 'node:assert/strict'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fixture } from '../../test/helpers.mjs'
import { bus } from '../../commands/index.mjs'
import { transaction } from '../../core/store.mjs'
import { digest } from '../../core/util.mjs'

const file = 'src/f.ts'
const body = 'export function f(cb){ cb() }'
const api = root => (name,args={},actor='human') => bus.dispatch(name,args,{root,actor})
const sqlite = (root,code) => execFileSync('python3',['-I','-c',`
import sqlite3
with sqlite3.connect('.invaria/state.sqlite') as db:
${code}
`],{cwd:root,encoding:'utf8'})

export const cases = {
  'first-rollback':()=>fixture({[file]:body},async root=>{
    const run = api(root)
    const status = await run('status'), history = await run('history')
    await assert.rejects(run('undo'),{code:'NOTHING_TO_UNDO'})
    assert.deepEqual(await run('history'),history)
    await assert.rejects(transaction(root,'write',async({write})=>{
      write.setPolicy({modules:{},entities:{}})
      assert.deepEqual(await run('status'),status)
      assert.deepEqual(await run('history'),history)
      throw Error('abort first writer')
    }),/abort first writer/)
    await assert.rejects(run('check',{out:'.invaria/report.json'}),{code:'INVALID_OUTPUT'})
    assert.deepEqual(await run('status'),status)
    assert.deepEqual(await run('history'),history)
    assert.equal((await run('policy show')).policy,null)
    assert.equal(sqlite(root,`
    print(db.execute("SELECT count(*) FROM sqlite_schema").fetchone()[0])
`).trim(),'0')
    assert.equal((await run('sync')).generationId,1)
    assert.equal((await run('history')).total,1)
    // A database containing real tables must never be treated as empty.
    sqlite(root,`
    db.execute("PRAGMA user_version=0")
`)
    for (const command of ['history','sync']) await assert.rejects(run(command),{code:'STATE_VERSION'})
  }),
  'append-only':()=>fixture({[file]:body},async root=>{
    const run = api(root)
    await run('sync')
    const before = await run('history')
    sqlite(root,`
    for statement in ["UPDATE op_log SET actor='other'", "DELETE FROM op_log",
                      "INSERT OR REPLACE INTO op_log SELECT * FROM op_log LIMIT 1"]:
        try:
            db.execute(statement)
        except sqlite3.IntegrityError as error:
            assert 'Append-only' in str(error)
        else:
            raise AssertionError("Log replacement was accepted")
`)
    assert.deepEqual(await run('history'),before)
  }),
  'log-failure':()=>fixture({[file]:body},async(root,put)=>{
    const run = api(root)
    await run('sync')
    const {id} = (await run('uncertainties')).items[0]
    const capture = ()=>Promise.all(['history','status','facts','model','projection'].map(name=>run(name))
      .concat(run('uncertainty history',{id})))
    const before = await capture()
    // Fail on the *last* audit row, after the new generation and preceding
    // rows have been written to the transaction.
    sqlite(root,`
    db.execute("""CREATE TRIGGER fail_log BEFORE INSERT ON op_log
      WHEN NEW.op_id='generation.commit' BEGIN SELECT RAISE(ABORT,'injected log failure'); END""")
`)
    await assert.rejects(run('uncertainty dismiss',{id,rationale:'rollback'}),/injected log failure/)
    assert.deepEqual(await capture(),before)
    put({[file]:'export function noCallback() {}'})
    await assert.rejects(run('sync'),/injected log failure/)
    assert.deepEqual(await capture(),before)
  }),
  'upgrade-v3':()=>fixture({[file]:body},async root=>{
    const run = api(root)
    const original = await run('sync')
    // Simulate the v3 layout before additive cache and history extensions.
    sqlite(root,`
    for name in ('settings_facts','query_reads','analysis_state','durability','op_log'):
        db.execute('DROP TABLE '+name)
`)
    assert.equal((await run('history')).total,0)
    assert.equal((await run('facts')).generationId,1)
    assert.equal(sqlite(root,`
    print(db.execute("SELECT count(*) FROM sqlite_schema WHERE name='op_log'").fetchone()[0])
`).trim(),'0')
    const next = await run('sync')
    assert.equal(next.factsSha,original.factsSha)
    assert.equal(next.generationId,2)
    assert.equal((await run('history')).total,1)
  }),
  'ordered-undo':()=>fixture({[file]:body},async root=>{
    const run = api(root)
    assert.equal((await run('history')).total,0)
    assert(!fs.existsSync(path.join(root,'.invaria')))
    const initial = await run('sync')
    const {id} = (await run('uncertainties')).items[0]
    const args = {id,rationale:'closed over input',actorId:'agent-test'}
    const decision = await run('uncertainty dismiss',args,'ai')
    await run('policy set-rule',{type:'acyclic',value:true})
    const before = await run('history')
    assert.deepEqual(before.items.map(r=>r.actor),['human','ai','human'])
    assert.deepEqual(before.items[1].input,args)
    assert.equal(before.items[1].generationId,decision.generationId)
    assert.equal(before.items[2].afterSha,before.items[1].beforeSha)
    assert.deepEqual(before.items[2].steps.map(s=>s.opId),['l1.initialize','l2.commitFacts','uncertainty.revalidateStale','generation.commit'])
    assert.deepEqual((await run('history',{limit:1,offset:1})).items,[before.items[1]])
    await assert.rejects(run('undo',{},'ai'),{code:'HUMAN_REQUIRED'})
    await assert.rejects(run('undo',{id:2}),{code:'HISTORY_CHANGED'})
    await assert.rejects(run('undo',{generationId:1}),{code:'GENERATION_CHANGED'})
    await assert.rejects(run('policy set-rule',{type:'layers',value:[['bad']]}),{code:'INVALID_POLICY'})
    assert.deepEqual(await run('history'),before)
    await run('undo',{id:3})
    assert.equal((await run('policy show')).policy,null)
    assert.equal((await run('uncertainties')).items[0].status,'dismissed')
    const undo = await run('undo',{},'ai')
    assert.equal(undo.generationId,5)
    assert.equal(undo.factsSha,initial.factsSha)
    assert.equal((await run('uncertainties')).items[0].status,'pending')
    assert.equal((await run('uncertainty history',{id})).items.at(-1).undoOf,2)
    assert.deepEqual((await run('history')).items.map(r=>[r.id,r.undoOf??null,r.undoneBy??null]),
      [[5,2,null],[4,3,null],[3,null,4],[2,null,5],[1,null,null]])
    await assert.rejects(run('undo'),{code:'NOTHING_TO_UNDO'})
    return {actual:{writes:5,rolledBack:4}}
  }),
  'undo-revalidate':()=>fixture({[file]:body,'invaria.analysis.json':{ecmascript:{variants:{prod:{}}}}},async(root,put)=>{
    const run = api(root)
    const {factsSha} = await run('sync')
    const {id} = (await run('uncertainties')).items[0]
    await run('uncertainty dismiss',{id,rationale:'old function'})
    await run('plugin disable',{id:'lang-ecmascript'})
    assert.equal((await run('uncertainties')).items[0].kind,'unmodeled-boundary')
    put({[file]:body.replace('cb()','cb(1)'),'invaria.analysis.json':null})
    const rollback = await run('undo')
    assert.equal(rollback.factsSha,factsSha)
    assert.equal((await run('uncertainties')).items[0].status,'dismissed')
    assert.deepEqual((await run('status')).variants,['default','prod'])
    await run('uncertainty reopen',{id,rationale:'revisit'})
    await run('sync')
    await run('undo')
    assert.equal((await run('uncertainties')).items[0].status,'stale')
    assert.equal((await run('uncertainty inspect',{id})).uncertainty.resolution.staleReason,'code-changed')
  }),
  'undo-path-order':()=>fixture({
    'src/first.ts':'export function value(){return 1}',
    'src/second.ts':'export function value(){return 2}',
    'src/use.ts':"import {value} from '@lib/first';value()"
  },async root=>{
    const run = api(root)
    const config = paths=>run('plugin config',{id:'lang-ecmascript',config:{paths}})
    const current = async()=>(await run('facts')).facts.calls[0].to
    const first = await config({'@lib/*':['src/*'],'@lib/first':['src/second']})
    assert.equal(await current(),'src/first.ts#value')
    await config({'@lib/first':['src/second'],'@lib/*':['src/*']})
    assert.equal(await current(),'src/second.ts#value')
    const change = (await run('history')).items[0]
    assert(change.reversible)
    assert.notEqual(change.steps[0].beforeSha,change.steps[0].afterSha)
    const undone = await run('undo',{id:change.id})
    assert.equal(await current(),'src/first.ts#value')
    assert.equal(undone.factsSha,first.factsSha)
  }),
  async 'undo-install-profile'() {
    for (const key of ['custom','ecmascript']) {
      const profile = {ecmascript:{paths:{}},[key]:{variants:{alternate:{}}}}
      await fixture({[file]:body,'invaria.analysis.json':profile,
        'pack.json':{id:'fw-custom',kind:'framework',version:'1',optionsKey:key,languages:['lang-ecmascript'],
          rules:[{match:{kind:'call-anchor',module:'test'},emit:{kind:'uncertainty'}}]}},async(root,put)=>{
        const run = api(root)
        const installed = await run('plugin install',{source:'pack.json'})
        const {variants} = await run('status')
        assert.deepEqual(variants,['default','alternate'])
        const ordered = await Promise.all(variants.map(async variant=>(await run('facts',{variant})).facts))
        assert.equal(digest(ordered),installed.factsSha)
        const undo = await run('undo')
        const onDisk = JSON.parse(fs.readFileSync(path.join(root,'invaria.analysis.json'),'utf8'))
        assert.deepEqual(onDisk,profile)
        assert(!(await run('plugin list')).plugins.some(p=>p.id==='fw-custom'))
        if (key==='custom') {
          assert.equal(undo.change.omittedProfile,'custom')
          assert.deepEqual((await run('status')).variants,['default'])
          await assert.rejects(run('sync'),{code:'PROFILE'})
          put({'invaria.analysis.json':{ecmascript:profile.ecmascript}})
        } else {
          assert(!undo.change.omittedProfile)
          assert.deepEqual((await run('status')).variants,['default','alternate'])
        }
        const clean = await run('sync',{full:true})
        assert.equal(clean.snapshotSha,undo.snapshotSha)
        assert.equal(clean.factsSha,undo.factsSha)
      })
    }
  },
  'export-and-rollback':()=>fixture({[file]:body},async root=>{
    const run = api(root)
    await run('sync')
    const {id} = (await run('uncertainties')).items[0]
    await run('uncertainty dismiss',{id,rationale:'checked carefully'})
    const exported = await run('resolutions export')
    assert.equal(exported.count,1)
    const data = fs.readFileSync(exported.file,'utf8')
    const current = await transaction(root,'read',({read})=>read.resolutions())
    assert.deepEqual(JSON.parse(data),{schema:3,resolutions:current})
    assert(!data.includes(root))
    await run('resolutions export',{file:'copy.json'})
    assert.equal(fs.readFileSync(path.join(root,'copy.json'),'utf8'),data)
    const before = await run('history')
    for (const file of ['.invaria/state.sqlite','invaria.analysis.json','src/f.ts'])
      await assert.rejects(run('resolutions export',{file}),{code:'INVALID_OUTPUT'})
    await assert.rejects(run('check',{out:'.invaria/report.json'}),{code:'INVALID_OUTPUT'})
    assert.deepEqual(await run('history'),before)
    await run('undo')
    assert.equal((await run('resolutions export')).count,0)
  })
}
