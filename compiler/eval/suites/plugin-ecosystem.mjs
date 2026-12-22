import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fixture } from '../../test/helpers.mjs'
import { bus } from '../../commands/index.mjs'

const sample = name=>fs.readFileSync(new URL('../../../examples/plugins/'+name,import.meta.url),'utf8')
const language = sample('language.mjs')
const files = {
  'language.mjs':language,'framework.mjs':sample('framework.mjs'),'link.py':sample('link.py'),
  'manifest.json':JSON.parse(sample('manifest.json'))
}
const api = root => (name,args = {}) => bus.dispatch(name,args,{root})
export const cases = {
  'installed-probes':()=>fixture({}, async root=>{
    const run = api(root)
    const {results} = await run('plugin probe')
    const {plugins} = await run('plugin list')
    assert.equal(plugins.length,results.length)
    for (const row of results) {
      const {kind} = plugins.find(p=>p.id===row.id)
      assert(row.ok)
      assert.equal(row.checked,{language:'parse',framework:'lift',linker:'link'}[kind])
      if (kind==='language') assert(row.symbols && row.engine,row.id+' did not parse the probe')
    }
    assert(!fs.existsSync(path.join(root,'.invaria')))
    return {actual:results.map(r=>[r.id,r.checked])}
  }),
  'external-plugins':() => fixture(files,dir => fixture('plugins/sample',async root => {
    const run = api(root)
    for (const source of ['language.mjs','framework.mjs','manifest.json']) {
      const install = await run('plugin install',{source:path.join(dir,source)})
      assert.equal(install.previousGenerationId+1,install.generationId)
      assert((await run('plugin probe',{id:install.change.after.id})).results[0].ok)
    }
    const {facts} = await run('facts')
    assert.equal(facts.resources[0].name,'channel')
    assert.equal(facts.uncertainties[0].reason.code,'NO_RECEIVER')
    await run('plugin config',{id:'fw-demo',config:{name:'queue'}})
    assert.equal((await run('facts')).facts.resources[0].name,'queue')
    await assert.rejects(run('plugin config',{id:'fw-demo',config:{name:0}}),/string/)
    await run('plugin disable',{id:'link-demo'})
    assert.equal((await run('facts')).facts.uncertainties[0].kind,'unmodeled-boundary')
    await run('plugin enable',{id:'link-demo'})
    for (const id of ['link-demo','fw-demo','lang-demo']) await run('plugin remove',{id})
    assert(!(await run('plugin list')).plugins.some(p => p.id.endsWith('-demo')))
    assert.equal((await run('facts')).facts.files[0].language,null)
  })),
  'plugin-rollback':() => fixture({'src/a.demo':'send'}, async (root,put) => {
    const run = api(root)
    await run('sync')
    const before = await run('status')
    for (const bad of [language.replace('line:1','line:99'),language.replace('symbols:[symbol],',''),
      language.replace('symbols:[symbol],',"symbols:[symbol],reexports:[{...site,target:'missing',name:'a',imported:'b'}],"),
      language.replace("kind:'language'","kind:'bogus'"),language.replace('parse({files,virtualStubs})','noMethod()')]) {
      put({'bad.mjs':bad})
      await assert.rejects(run('plugin install',{source:'bad.mjs'}),{code:'PLUGIN_CONTRACT'})
    }
    put({'bad.py':'raise SystemExit(7)','bad.json':{...files['manifest.json'],entry:'bad.py'}})
    await assert.rejects(run('plugin install',{source:'bad.json'}),{code:'PLUGIN_FAILED'})
    assert.deepEqual(await run('status'),before)
    assert(!(await run('plugin list')).plugins.some(p => !p.builtin))
  }),
  'linker-degradation':async ()=>{
    const actual = {}
    for (const [name,id,entity] of [['polyglot/sqlite','linker-sql-schema','stock'],['review','linker-source','documents']])
      await fixture(name,async root=>{
        const run = api(root)
        await run('sync',{initFromRepo:true})
        const {facts} = await run('facts')
        const {verdict} = await run('plugin disable',{id})
        assert.equal(verdict,'blocked')
        const {model} = await run('model')
        assert.equal(model.accesses.length,0)
        const pending = model.uncertainties.filter(u=>u.kind==='unmodeled-boundary')
        assert.equal(pending.length,id==='linker-source'?3:2)
        for (const u of pending) {
          assert.equal(u.scope,'CRITICAL_PROTECTED')
          assert.deepEqual(u.entities,[entity])
          assert.equal(u.evidence.candidates.length,1)
          assert.equal(u.evidence.candidateSetClosed,false)
        }
        actual[name] = pending.map(u=>u.subject.effectBound).sort()
        assert(actual[name].includes('may-write'))
        await run('plugin enable',{id})
        assert.deepEqual((await run('facts')).facts,facts)
      })
    return {actual}
  },
  'anchor-consumption':()=>fixture({
    ...files,'src/event.demo':'send',
    'language.mjs':language.replace('symbols:[symbol],',
      "symbols:[symbol],consumers:[{...site,from:symbol.id,key:'raw:send',anchorId:file+'#send'}],")
  },async root=>{
    const run=api(root)
    await run('plugin install',{source:'language.mjs'})
    const hasFallback = async ()=>(await run('facts')).facts.uncertainties.some(u=>u.reason.summary.includes('raw:send'))
    assert(await hasFallback())
    await run('plugin install',{source:'framework.mjs'})
    assert(!await hasFallback())
    assert((await run('facts')).facts.uncertainties.some(u=>u.reason.summary.includes('message:channel')))
    await run('plugin disable',{id:'fw-demo'})
    assert(await hasFallback())
  }),
  'framework-degradation':async () => {
    for (const [id,files] of [['fw-django-orm','polyglot/django'],['fw-drizzle',{
      'src/db.ts':`import {drizzle} from 'drizzle-orm/node-sqlite'
import {sqliteTable} from 'drizzle-orm/sqlite-core'
export const users=sqliteTable('users', {})
const db=drizzle('user.db')
export function run(){ db.delete(users).run() }`
    }]]) await fixture(files,async root => {
      const run = api(root)
      await run('sync')
      const {facts} = await run('facts')
      assert(facts.accesses.some(a => a.kind === 'write'),id)
      await run('plugin disable',{id})
      const {facts:disabled} = await run('facts')
      assert.deepEqual(disabled.symbols,facts.symbols)
      assert.deepEqual(disabled.calls,facts.calls)
      assert(!disabled.accesses.some(a => a.kind === 'write'))
      assert(disabled.uncertainties.some(u => u.kind === 'unmodeled-boundary'))
      await run('plugin enable',{id})
      assert.deepEqual((await run('facts')).facts,facts)
    })
  },
  'virtual-stubs':() => fixture({'src/a.demo':'send',...files},async root => {
    const run = api(root)
    await run('plugin install',{source:'language.mjs'})
    await run('plugin install',{source:'framework.mjs'})
    assert.equal((await run('facts')).facts.symbols[0].doc,'injected')
    await run('plugin disable',{id:'fw-demo'})
    assert.equal((await run('facts')).facts.symbols[0].doc,'')
    assert(fs.existsSync(path.join(root,'.invaria/state.sqlite')))
  })
}
