// Real working-tree probe. All mutations are confined to a disposable copy of the pinned files.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { snapshot } from '../../src/snapshot.mjs'
import { run } from '../../src/index/store.mjs'
import { cli,root } from './meter.mjs'
import sample from '../../test/saleor/may-write-sites.json' with {type:'json'}

const {values:{main,lite,saleor}} = parseArgs({options:{main:{type:'string'},lite:{type:'string'},saleor:{type:'string'}}})
assert(main && lite && saleor,'Pass --main --lite --saleor')
const {fixture} = await import(resolve(main,'compiler/test/helpers.mjs'))
const view = snapshot(saleor,{src:'saleor',ref:sample.saleor,include:'**/*.py',exclude:'**/{test,tests,migrations}/**'})
assert.deepEqual([view.files.length,view.total],[1145,7281277])
const files = Object.fromEntries([...view.entries].map(([path,e])=>[path,e.text]))
const source = 'saleor/app/tasks.py', name = '_raw_remove_deliveries'
const original = files[source], shifted = '# index experiment\n'+original
const changed = shifted.replace('payloads.using(settings.DATABASE_CONNECTION_REPLICA_NAME)','payloads.using(settings.TEST_REPLICA)')
assert.notEqual(changed,shifted)

await fixture(files,async (dir,put)=>{
  const cache = dir+'-index', scope = ['--root',dir,'--src','saleor']
  const index = (...args)=>cli(join(root,'src/index/cli.mjs'),[...args,'--cache',cache])
  const report = {}
  const cost = r=>({ms:+r.ms.toFixed(2),peakKiB:r.kib})
  let previous, saved
  for (const [stage,text] of Object.entries({cold:original,unchanged:original,trivia:shifted,body:changed,restore:original})) {
    console.error('Saleor',stage)
    if (stage !== 'cold' && stage !== 'unchanged') put({[source]:text})
    const line = text.slice(0,text.indexOf('def '+name+'(')).split('\n').length
    let mainSync = null, mainFind = null
    if (!report.mainError) {
      const baseline = cli(join(main,'compiler/cli.mjs'),['sync',...scope],true)
      if (baseline.error) {
        assert.equal(baseline.error.code,'PLUGIN_FAILED')
        assert.match(baseline.error.message,/lang-python.*Worker RSS limit exceeded/)
        report.mainError = {stage,...baseline}
      } else {
        const old = cli(join(main,'compiler/cli.mjs'),['find',name,'--root',dir])
        assert(JSON.parse(old.stdout).items.some(r=>r.site?.file === source && r.site.line === line))
        mainSync = cost(baseline)
        mainFind = cost(old)
      }
    }
    const light = cli(join(lite,'src/cli.mjs'),['search','def '+name+'(','--locations','--sensitive',...scope])
    const current = JSON.parse(light.stdout)
    assert(current.items.some(r=>r.file === source && r.line === line))
    const sync = index('sync',...scope)
    const {g,snapshot:id,parsed,invalidated,gaps} = JSON.parse(sync.stdout)
    assert.equal(gaps,undefined)
    assert.equal(id,current.snapshot)
    const find = index('find',name,'--snapshot',id)
    assert(JSON.parse(find.stdout).items.some(r=>r.file === source && r.span[0] === line))
    const pin = {cache,snapshot:id,g}
    const [fn] = (await run('find',{...pin,name,details:true})).items
    saved ??= fn
    assert.deepEqual([fn.id,fn.signature],[saved.id,saved.signature])
    assert.equal(fn.syntax === saved.syntax,stage !== 'body')
    if (previous) {
      const keys = (await run('changes',{...pin,since:previous.g})).items.map(r=>r.key)
      assert.deepEqual(keys,['body','restore'].includes(stage) ? ['body:'+fn.id,'file:'+source] : [])
    }
    assert.equal(parsed,stage === 'cold' ? 1145 : stage === 'unchanged' ? 0 : 1)
    previous = pin
    report[stage] = {mainSync,mainFind,liteSearch:cost(light),indexSync:cost(sync),
      indexFind:cost(find),parsed,invalidated,g}
  }
  report.dbBytes = {main:report.mainError ? null : fs.statSync(join(dir,'.invaria/state.sqlite')).size,
    index:fs.statSync(join(cache,'index.sqlite')).size}
  console.log(JSON.stringify(report,null,2))
},'copy')
