import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { encode } from 'gpt-tokenizer/encoding/o200k_base'
import { snapshot, json } from '../snapshot.mjs'
import { root, repository } from './fixture.mjs'
import { replay } from './replay.mjs'
import { warehouse } from './warehouse.mjs'

const out = path.join(root,'output/extended/warehouse')
fs.mkdirSync(out,{recursive:true})
const work = fs.mkdtempSync(path.join(out,'cold-'))
try {
  const fixture = path.join(work,'fixture')
  const { violations, expected } = warehouse(fixture)
  const repo = path.join(work,'repo')
  const { commit, git } = repository(repo,fixture)
  const { sources } = snapshot(repo)
  const good = commit('good')
  const bad = commit('bad', violations)
  const fixed = commit('fixed',sources)
  const { invoke,check,load,save,results,isolated,interfaces } = replay(out,work,repo)
  git('bundle','create',path.join(work,'warehouse.bundle'),'--all')
  fs.copyFileSync(path.join(work,'warehouse.bundle'),path.join(out,'warehouse.bundle'))
  fs.cpSync(fixture,path.join(out,'repo'),{recursive:true})
  const ok = check('good',0,'check','--head',good)
  const model = load('good')
  assert.deepEqual(ok.counts,{files:50,calls:26,internalCalls:13,edges:9})
  assert(model.modules.every(m=>m.note.state==='current'))
  assert.equal(model.facts.adapters.length,14)
  const captions=model.entities.flatMap(e=>e.targets.map(id=>model.facts.symbols.find(s=>s.id===id).doc))
  assert.equal(new Set(captions).size,13)
  assert(captions.includes('预留图书') && captions.includes('预留样品'))
  const extensions = [...new Set(Object.keys(sources).map(f=>path.extname(f)))].sort()
  assert.deepEqual(extensions,['.c','.cpp','.cs','.dart','.go','.h','.java','.js','.kt','.lua','.php','.py','.rb','.rs','.scala','.swift','.ts'])
  assert.deepEqual(model.facts.calls.filter(c=>c.via).map(c=>c.via.name),['Hold','ReserveBulk'])
  const pr = check('pr',1,'pr','--base',good,'--head',bad)
  assert.equal(pr.pr.added.length,13)
  const fail = load('pr')
  assert.equal(fail.pr.patches.length,13)
  assert.equal(fail.edges.find(e=>e.from==='orders'&&e.to==='ledger').evidence.filter(a=>a.breach).length,13)
  assert.equal(fail.modules.find(m=>m.id==='orders').note.state,'stale')
  for (const d of pr.diagnostics) {
    assert.equal(d.rule,'OWNER_WRITE')
    assert.equal(d.entity,expected[d.file])
    assert(fail.pr.patches.find(p=>p.file===d.file).hunks.some(h=>h.lines.includes('+'+violations[d.file].split('\n')[d.line-1])))
  }
  const fix = check('fixed',0,'pr','--base',bad,'--head',fixed)
  assert.deepEqual(fix.pr.fixed,pr.diagnostics)
  const full = {files:Object.keys(sources).length,tokens:encode(Object.entries(sources).map(([f,s])=>f+'\n'+s).join('\n')).length}
  const routes = {}
  for(const entity of model.entities) {
    const entry = entity.entries[0].split('#')[1]
    const text = invoke(entity.id,0,['route',entity.id,entry,'--model',path.join(out,'good/model.json')])
    const reads = [...new Set([...text.matchAll(/(src\/[\w/.-]+):\d+/g)].map(m=>m[1]))]
    const caller = Object.keys(expected).find(f=>expected[f]===entity.id)
    assert(text.includes('CALL '+caller+':') && text.includes('ENTRY '+entity.targets[0].split('#')[0]+':'))
    const write = model.facts.accesses.find(a=>a.kind==='write'&&a.binding===entity.binding)
    assert(text.includes('WRITE via ') && text.includes(write.file+':'+write.line))
    assert.equal(reads.length,entity.id==='bulk'?3:2)
    routes[entity.id] = {entry, reads, tokens:encode(text).length}
    assert(routes[entity.id].tokens < full.tokens * .10)
    save(entity.id+'.txt',text)
  }
  save('report.json',json({ node:process.version, engine:ok.engine, isolated, interfaces, versions:{good,bad,fixed},
    extensions,counts:ok.counts, policyHash:ok.policyHash, results, issues:pr.diagnostics, encoding:'o200k_base', full, routes }))
  console.log('Verified one 16-language tree, 13 distinct writes and fixes, 13 routes',full)
} finally { fs.rmSync(work,{recursive:true}) }
