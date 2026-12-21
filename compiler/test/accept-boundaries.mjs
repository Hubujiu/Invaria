import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {encode} from 'gpt-tokenizer/encoding/o200k_base'
import {json} from '../snapshot.mjs'
import {repository,root} from './fixture.mjs'
import {replay} from './replay.mjs'
import {projects,fixture} from './boundary-cases.mjs'

const base=path.join(root,'output/boundary')
const languages={}
for(const id of projects) {
  const {dir,file,source,input,bad,actor,unknown,relaxation,kind}=fixture(id)
  const out=path.join(base,id)
  fs.mkdirSync(out,{recursive:true})
  const work=fs.mkdtempSync(path.join(out,'run-'))
  try {
    const repo=path.join(work,'repo')
    const {git,commit}=repository(repo,dir)
    const versions={good:commit('good'),bad:commit('bad',{[file]:bad}),relaxed:commit('relaxed',relaxation)}
    git('checkout','-q','bad')
    versions.fixed=commit('fixed',{[file]:source})
    versions.unknown=commit('unknown',{[file]:unknown})
    git('checkout','-q','good')
    versions.review=commit('review',relaxation)
    git('checkout','-q','main')
    git('bundle','create',path.join(work,id+'.bundle'),'--all')
    fs.copyFileSync(path.join(work,id+'.bundle'),path.join(out,id+'.bundle'))
    const {invoke,check,load,save,isolated,interfaces,results}=replay(out,work,repo)
    const scan=JSON.parse(invoke('scan',0,['scan','--head',versions.good]))
    assert.deepEqual(scan.problems,[])
    const spec=JSON.parse(invoke('draft',0,['draft','--head',versions.good]))
    assert.deepEqual(spec.entities.Stock,JSON.parse(input.policy).entities.stock)
    const good=check('good',0,'check','--head',versions.good)
    const confirmed=load('good')
    for(const view of [confirmed,...confirmed.variants??[]]) {
      assert(view.modules.every(m=>m.note.state==='current'))
      assert(view.entities[0].paths[0])
      assert(view.facts.calls.some(c=>c.to===view.entities[0].targets[0]))
    }
    const fail=check('bad',1,'check','--head',versions.bad)
    const pr=check('pr',1,'pr','--base',versions.good,'--head',versions.bad)
    const violation=load('pr')
    assert.deepEqual(pr.diagnostics,fail.diagnostics)
    const [issue]=pr.diagnostics
    const location={native:[6,5],dispatch:[8,9],sqlalchemy:[26,36],jdbc:[12,17]}[id]
    assert.deepEqual(pr.diagnostics.map(d=>[d.rule,d.file,d.line,d.column,d.proof?.kind]),[['OWNER_WRITE',file,...location,kind]])
    assert.deepEqual(pr.pr.added,[issue.id])
    assert(violation.pr.patches[0].hunks.some(h=>h.lines.includes('+'+bad.split('\n')[issue.line-1])))
    for(const view of [violation,...violation.variants??[]]) {
      assert.equal(view.modules.find(m=>m.id===actor).note.state,'stale')
      assert.equal(view.modules.find(m=>m.id==='ledger').note.state,'stale')
      assert.equal(view.modules.find(m=>m.id==='inventory').note.state,id==='dispatch'?'stale':'current')
    }
    assert(!json(violation).includes(JSON.parse(input.guide)[actor].text))
    if(id==='native') {
      assert.equal(issue.variant,'fast')
      assert.deepEqual(pr.checks.map(x=>[x.id,x.findings]),[['default',0],['fast',1]])
      assert.equal(issue.proof.origin.file,'src/ledger/operations.h')
      assert.equal(violation.facts.skipped[0].file,file)
      const active=violation.variants[0]
      assert.deepEqual([violation,active].map(v=>v.facts.skipped.find(s=>s.reason==='rust-cfg').line),[11,6])
      assert.deepEqual([violation,active].map(v=>v.facts.calls.find(c=>c.proof?.detail==='reserve!').proof.origin.line),[7,12])
      assert.equal(active.facts.accesses.find(a=>a.kind==='write'&&a.file===file).line,6)
      assert(!violation.facts.accesses.some(a=>a.file===file&&a.kind==='write'))
      assert.equal(active.modules[1].digest,violation.modules[1].digest)
    }
    const fixed=check('fixed',0,'pr','--base',versions.bad,'--head',versions.fixed)
    assert.deepEqual(fixed.pr.fixed,pr.diagnostics)
    assert(load('fixed').modules.every(m=>m.note.state==='current'))
    const unresolved=check('unknown',1,'check','--head',versions.unknown)
    assert(unresolved.diagnostics.length&&unresolved.diagnostics.every(d=>d.status==='unknown'))
    if(id==='dispatch') {
      assert.equal(unresolved.diagnostics.length,1)
      const [d]=unresolved.diagnostics
      assert.deepEqual(d.proof.candidates.map(c=>[c.name,c.line]),[['inventory.Api.Hold',12],['inventory.Api.Reserve',7]])
      assert.deepEqual(d.proof.candidates.map(c=>c.surface),['private','entry'])
      assert.equal(d.proof.origin.line,7)
      assert(!load('unknown').facts.calls.some(c=>c.file===file))
    }
    const relaxed=check('relaxed',1,'pr','--base',versions.bad,'--head',versions.relaxed)
    assert(relaxed.pr.policy.requiresApproval)
    assert.deepEqual(relaxed.pr.retained,[issue.id])
    assert.deepEqual(relaxed.pr.policy.candidate,[])
    assert.deepEqual(relaxed.pr.fixed,[])
    const pending=check('review',3,'pr','--base',versions.good,'--head',versions.review)
    assert(pending.pr.policy.requiresApproval)
    assert.deepEqual(pending.pr.policy.candidate,[])
    const full={files:Object.keys(input.sources).length,tokens:encode(Object.entries(input.sources).map(([f,s])=>f+'\n'+s).join('\n')).length}
    const routes={}
    const navigate=(name,scenario,flags=[])=>{
      const text=invoke(name,scenario==='good'?0:1,['route','stock','Reserve','--model',path.join(out,scenario,'model.json'),...flags])
      const reads=[...new Set([...text.matchAll(/(src\/[\w/.-]+):\d+/g)].map(m=>m[1]))]
      assert(text.includes('CALL ')&&text.includes('ENTRY ')&&text.includes('WRITE via '))
      if(scenario==='pr')assert(text.includes('OWNER_WRITE')&&text.includes(file+':'+issue.line))
      save(name+'.txt',text)
      routes[name]={reads,tokens:encode(text).length}
      return text
    }
    const normal=navigate('route','good')
    navigate('locations','good',['--locations'])
    navigate('repair','pr')
    assert(routes.route.reads.length<full.files)
    assert(routes.locations.tokens<full.tokens)
    if(id==='native') {
      assert.match(normal,/macro reserve!/)
      assert.match(normal,/dispatch Writer::apply/)
      assert.match(normal,/macro DEBIT/)
      const target=navigate('fast','pr',['--variant','fast'])
      assert.match(target,/BUILD fast/)
    }
    if(id==='dispatch')assert.match(normal,/reflection inventory.Api.Reserve/)
    if(id==='sqlalchemy')assert.match(normal,/SQLAlchemy/)
    if(id==='jdbc'){
      assert.match(normal,/reflection inventory.Api.Reserve/)
      assert.match(normal,/JDBC PreparedStatement.executeUpdate/)
      assert.equal(issue.proof.origin.line,10)
    }
    languages[id]={versions,isolated,interfaces,engine:good.engine,policyHash:good.policyHash,counts:good.counts,
      results,issues:pr.diagnostics,unknown:unresolved.diagnostics,encoding:'o200k_base',full,routes}
  } finally {
    fs.rmSync(work,{recursive:true,force:true})
  }
}
assert.equal(new Set(Object.values(languages).map(r=>r.policyHash)).size,1)
fs.writeFileSync(path.join(base,'report.json'),json({node:process.version,languages}))
console.log('PASS 3 additional Git projects using one identical ownership policy')
