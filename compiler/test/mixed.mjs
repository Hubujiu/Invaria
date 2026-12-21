import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { encode } from 'gpt-tokenizer/encoding/o200k_base'
import { json, snapshot } from '../snapshot.mjs'
import { root, repository } from './fixture.mjs'
import { replay } from './replay.mjs'

const out = path.join(root,'output/polyglot/mixed')
fs.mkdirSync(out,{recursive:true})
const work = fs.mkdtempSync(path.join(out,'cold-'))
const repo = path.join(work,'repo')

try {
  const { git, commit } = repository(repo,path.join(root,'examples/polyglot/mixed'))
  const { sources } = snapshot(repo)
  const good = commit('good')
  const js = 'src/orders/checkout.ts', py = 'src/orders/returning.py'
  const java = 'src/orders/Counter.java', go = 'src/orders/ship.go'
  const bad = commit('bad',{
    [js]: "import { Stock } from '../ledger/web.js'\n"+sources[js].replace('  return', '  Stock.set(sku, 0)\n  return'),
    [py]: 'from ledger.quarantine import Returned\n'+sources[py].replace('    return','    Returned[sku] = 0\n    return'),
    [java]: sources[java].replace('        return','        ledger.Display.Shelf.remove(sku);\n        return'),
    [go]: sources[go].replace('import "packing"','import "packing"\nimport "ledger"').replace('\treturn','\tledger.Boxes[size]--\n\treturn')
  })
  const { invoke,check,load,save,results,isolated,interfaces } = replay(out,work,repo)
  git('bundle','create',path.join(work,'mixed.bundle'),'--all')
  fs.copyFileSync(path.join(work,'mixed.bundle'),path.join(out,'mixed.bundle'))
  const scan = JSON.parse(invoke('scan',0,['scan','--head',good]))
  const ok = check('good',0,'check','--head',good)
  assert.deepEqual(ok.counts,{ files:12,calls:8,internalCalls:4,edges:8 })
  const model = load('good')
  assert.deepEqual(model.facts,scan)
  assert.deepEqual(scan.adapters.map(a=>[a.id,a.files.length]),[['ecmascript',3],['go',3],['java',3],['python',3]])
  const links = scan.calls.filter(c=>c.file.startsWith('src/orders/'))
  assert.deepEqual(links.map(c=>[c.file,c.to]),[
    [java,'src/stores/Register.java#Sell'], [js,'src/inventory/web.js#Reserve'],
    [py,'src/returns/intake.py#Receive'], [go,'src/packing/supply.go#Reserve']
  ])
  const pr = check('pr',1,'pr','--base',good,'--head',bad)
  assert.equal(pr.pr.added.length,4)
  assert.deepEqual(pr.diagnostics.map(d=>[d.rule,d.file,d.entity]),[
    ['OWNER_WRITE',java,'shelf'], ['OWNER_WRITE',js,'stock'],
    ['OWNER_WRITE',py,'quarantine'], ['OWNER_WRITE',go,'boxes']
  ])
  const reviewed = load('pr')
  assert.equal(reviewed.pr.patches.length,4)
  assert.equal(reviewed.modules.find(m=>m.id==='orders').note.state,'stale')
  assert.equal(reviewed.edges.find(e=>e.from==='orders' && e.to==='ledger').evidence.filter(x=>x.breach).length,4)
  const fullText = Object.entries(sources).map(([file,src])=>file+'\n'+src).join('\n')
  const full = { files:Object.keys(sources).length, tokens:encode(fullText).length }
  const routes = {}
  for(const [entity, entry, write, expected] of [
    ['stock','Reserve','Stock.set','src/inventory/web.js'],
    ['boxes','Reserve','ledger.Boxes[size]--','src/packing/supply.go'],
    ['quarantine','Receive','Returned[sku] =','src/returns/intake.py'],
    ['shelf','Sell','Shelf.put','src/stores/Register.java']
  ]) {
    const text = invoke(entity,0,['route',entity,entry,'--model',path.join(out,'good/model.json')])
    assert(text.includes('ENTRY '+expected+':') && text.includes(write))
    const reads = [...new Set([...text.matchAll(/(src\/[\w/.-]+):\d+/g)].map(m=>m[1]))]
    assert.equal(reads.length,2)
    assert(encode(text).length < full.tokens)
    save(entity+'.txt',text)
    routes[entity] = { reads, tokens:encode(text).length }
  }
  save('report.json',json({ node:process.version, engine:ok.engine, isolated, interfaces, versions:{good,bad},
    counts:ok.counts, policyHash:ok.policyHash, results, links, diagnostics:pr.diagnostics, encoding:'o200k_base', full, routes }))
  console.log('Verified mixed snapshot, distinct same-name calls and four independent direct writes')
} finally { fs.rmSync(work,{recursive:true}) }
