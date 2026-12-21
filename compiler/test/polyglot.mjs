import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { encode } from 'gpt-tokenizer/encoding/o200k_base'
import { hash, json, snapshot } from '../snapshot.mjs'
import { draft } from '../architecture.mjs'
import { repository, root } from './fixture.mjs'
import { replay } from './replay.mjs'
import { additional, variations } from './variations.mjs'

const extended = process.argv.includes('--extended')
const out = path.join(root, extended ? 'output/extended' : 'output/polyglot')
fs.mkdirSync(out, { recursive: true })
const languages = extended ? additional : ['typescript', 'javascript', 'python', 'java', 'go']
const example = lang => path.join(root, 'examples/polyglot', lang)
const policy = snapshot(example('typescript')).policy
const report = { node: process.version, policyHash: hash(policy), encoding: 'o200k_base', languages: {} }

// Insert a real, type-correct new operation into checkout. Each write uses a
// local alias so the check must bind symbols, not look for a particular spelling.
function variants(file, body) {
  let src, write, unknown
  if (/\.[jt]s$/.test(file)) {
    src = "import { Stock as units } from '../ledger/data." + file.split('.').at(-1) + "'\n" + body
    write = "const cache = units\n  cache.set(sku, 0)"
    unknown = "const op = qty > 0 ? 'delete' : 'has'\n  units[op](sku)"
  } else if (file.endsWith('.py')) {
    src = 'from ledger.data import Stock as units\n' + body
    write = 'cache = units\n    cache[sku] = 0'
    unknown = 'getattr(units, sku)()'
  } else if (file.endsWith('.java')) {
    src = body
    write = 'var cache = ledger.Data.Stock;\n        cache.put(sku, 0);'
    unknown = 'ledger.Data.Stock.entrySet();'
  } else {
    src = body.replace('import "inventory"', 'import "inventory"\nimport "ledger"')
    write = 'cache := ledger.Stock\n\tcache[sku] = 0'
    unknown = 'forward(ledger.Stock)'
  }
  const insert = text => src.replace(/^([ \t]+)return /m, '$1' + text + '\n$1return ')
  const direct = insert(write)
  const uncertain = insert(unknown) + (file.endsWith('.go') ? '\nfunc forward(any) {}\n' : '')
  const index = direct.indexOf('cache.', direct.indexOf('cache')+1)
  const site = direct.slice(0,index === -1 ? direct.indexOf('cache[') : index).split('\n')
  return { direct, uncertain, privateCall: body.replaceAll('Reserve','Hold'), line: site.length, column: site.at(-1).length+1 }
}

function run(lang, work) {
  const repo = path.join(work, 'repo')
  const dest = path.join(out, lang)
  const { git, commit } = repository(repo, example(lang))
  const initial = snapshot(repo)
  assert.equal(initial.policy,policy,'the policy must be byte-identical across languages')
  const orders = Object.keys(initial.sources).find(f=>f.startsWith('src/orders/'))
  const body = initial.sources[orders]
  const change = extended ? variations(lang,body) : variants(orders,body)
  const propose = JSON.parse(policy)
  propose.modules.inventory = [propose.modules.inventory, propose.modules.orders]
  delete propose.modules.orders
  const proposal = { 'invaria.json': json(propose) }
  const good = commit('good')
  const bad = commit('bad', { [orders]: change.direct })
  const relaxed = commit('relaxed', proposal)
  assert.equal(git('diff','--name-only',bad,relaxed),'invaria.json')
  const fixed = commit('fixed', { [orders]: body, 'invaria.json': policy })
  const unknown = commit('unknown', { [orders]: change.uncertain })
  const hidden = commit('hidden', { [orders]: change.privateCall })
  const review = commit('review', { [orders]: body, ...proposal })
  const { invoke, check, load, save, results, isolated, interfaces } = replay(dest, work, repo)
  git('bundle','create',path.join(work,lang+'.bundle'),'--all')
  fs.copyFileSync(path.join(work,lang+'.bundle'),path.join(dest,lang+'.bundle'))

  const ok = check('good',0,'check','--head',good)
  assert.equal(ok.policyHash, report.policyHash)
  const hybrid = lang === 'hybrid', bridge = lang === 'bridge' || hybrid || lang==='cgo'
  const files = hybrid ? 8 : bridge ? 7 : ['c','cpp','interop'].includes(lang) ? 6 : 4
  assert.deepEqual(ok.counts, { files, calls:hybrid?4:bridge?3:2, internalCalls:bridge?2:1, edges:3 })
  const model = load('good')
  assert(model.modules.every(m=>m.note.state==='current'), lang+' stale guide')
  assert.deepEqual(model.edges.map(e=>[e.from,e.to,e.evidence.map(r=>r.kind)]),[
    ['catalog','ledger',['read']], ['inventory','ledger',lang==='rust'?['read','read','write']:['django','sqlite'].includes(lang)?['write']:['read','write']],
    ['orders','inventory',hybrid?['call','call']:['call']]
  ])
  assert.deepEqual(draft(model.facts,model.sources).entities.Stock, JSON.parse(policy).entities.stock)
  assert.equal(model.facts.adapters.length,hybrid?4:bridge||lang==='sqlite'?3:lang==='interop'?2:1)
  assert.equal(model.facts.adapters.flatMap(a=>a.files).length,files)
  if(lang==='interop') assert.deepEqual(model.facts.calls.map(c=>c.via.name),['Hold','Reserve'])
  if(bridge) assert.deepEqual(model.facts.calls.map(c=>c.via.name),['Hold','Validate','Reserve',...(hybrid?['Reserve']:[])])
  const fail = check('pr',1,'pr','--base',good,'--head',bad)
  const [issue] = fail.diagnostics
  assert.deepEqual(fail.diagnostics.map(d=>[d.rule,d.file,d.line,d.column]),
    [['OWNER_WRITE',orders,change.line,change.column]])
  assert.deepEqual(fail.pr.added,[issue.id])
  assert.equal(load('pr').modules.find(m=>m.id==='orders').note.state,'stale')
  assert.equal(load('pr').pr.patches[0].file,orders)
  const fix = check('fixed',0,'pr','--base',bad,'--head',fixed)
  assert.deepEqual(fix.pr.fixed,[issue])
  const uncertain = check('unknown',1,'check','--head',unknown)
  assert.deepEqual(uncertain.diagnostics.map(d=>[d.rule,d.status,d.file]),[[lang==='sqlite'?'UNRESOLVED':'UNCERTAIN','unknown',orders]])
  const denied = check('private',1,'check','--head',hidden)
  assert.deepEqual(denied.diagnostics.map(d=>d.rule),['PRIVATE_ENTRY'])
  const kept = check('relaxed',1,'pr','--base',bad,'--head',relaxed)
  assert.deepEqual(kept.pr.retained,[issue.id])
  assert.equal(kept.pr.policy.requiresApproval,true)
  assert.deepEqual(kept.pr.policy.candidate,[])
  const approval = check('review',3,'pr','--base',good,'--head',review)
  assert.equal(approval.pr.policy.requiresApproval,true)
  assert.equal(approval.diagnostics.length,0)
  const file = path.join(dest,'good/model.json')
  const text = invoke('route',0,['route','stock','Reserve','--model',file])
  assert(text.includes('CALL '+orders+':'))
  assert(text.includes(bridge ? 'WRITE via Reserve → Validate → Hold src/inventory/' :
    'WRITE via Reserve → Hold src/inventory/'))
  if (bridge) assert(text.includes('VIA src/inventory/api.cpp:6 [C ABI Hold'))
  save('route.txt',text)
  invoke('map',0,['map','--model',file],true)
  for (const key of ['model.json','index.html']) assert.equal(results.at(-1)[key],results[0][key])
  const fullText = Object.entries(model.sources).map(([file,src])=>file+'\n'+src).join('\n')
  const full = { files:Object.keys(model.sources).length, tokens:encode(fullText).length }
  const routed = { files:new Set([...text.matchAll(/(src\/[\w/.-]+):\d+/g)].map(m=>m[1])).size, tokens:encode(text).length }
  assert(routed.files < full.files && routed.tokens < full.tokens)
  return { engine:ok.engine, isolated, interfaces, versions:{good,bad,relaxed,fixed,unknown,hidden,review}, counts:ok.counts,
    notes:model.modules.map(m=>[m.id,m.note.state]), results, issue, unknown:uncertain.diagnostics[0], full, routed }
}

for (const lang of languages) {
  const work = fs.mkdtempSync(path.join(out,'cold-'))
  try { report.languages[lang] = run(lang,work) }
  finally { fs.rmSync(work,{recursive:true}) }
}
fs.writeFileSync(path.join(out,'report.json'),json(report))
console.log('Verified the same ownership policy in',languages.join(', '))
