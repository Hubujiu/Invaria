import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { review } from '../pr.mjs'
import { snapshot, hash, json, limits } from '../snapshot.mjs'
import { render } from '../render.mjs'
import { verdict } from '../verdict.mjs'
import { sarif, summary } from '../report.mjs'
import { publish, verifyOutput } from '../publish.mjs'
import { sample, root, checkout, direct, relax, repository } from './fixture.mjs'

const base=snapshot(sample)
const marker='SENSITIVE_DATA_987'
const bad={...base,sources:{...base.sources,[checkout]:direct+'// '+marker+'\n'}}
const proposal={...bad,policy:relax(base.policy)+' '.repeat(6)}
const model=review(base,proposal)
const cli=(...args)=>spawnSync(process.execPath,['compiler/cli.mjs',...args],{encoding:'utf8',cwd:root})
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-publish-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}
test('SARIF and job summary carry baseline state, location and independent policy review without source excerpts',()=>{
  const data=sarif(model,'services/shop')
  const [issue,policy]=data.runs[0].results
  assert.equal(issue.ruleId,'OWNER_WRITE')
  assert.equal(issue.baselineState,'new')
  assert.equal(issue.level,'error')
  assert.deepEqual(issue.locations[0].physicalLocation,{
    artifactLocation:{uri:'services/shop/'+checkout},region:{startLine:9,startColumn:17}
  })
  assert.equal(policy.ruleId,'POLICY_REVIEW')
  assert.equal(policy.level,'warning')
  assert.equal(data.runs[0].properties.exitCode,1)
  assert.equal(sarif(review(bad,proposal)).runs[0].results[0].baselineState,'unchanged')
  assert.equal(sarif(review(base,{...base,policy:'{'})).runs[0].results[0].ruleId,'POLICY_INVALID')
  const text=summary(model)
  assert(text.includes('待')||text.includes('独立审批'))
  assert(!(text+json(data)).includes(marker))
  assert(!(text+json(data)).includes('stock.set('))
  assert.throws(()=>summary(model,'..'),/prefix/)
})
test('publication is a complete unit, with a pinned manifest and the gate exit preserved',t=>{
  const out=temp(t)
  publish(out,model,render(model))
  const raw=name=>fs.readFileSync(path.join(out,name))
  const pin=hash(raw('manifest.json'))
  assert.equal(verifyOutput(out,pin).exit,1)
  const verified=cli('verify',out,'--sha256',pin)
  assert.equal(verified.status,1)
  assert.equal(JSON.parse(verified.stdout).status,'blocked')
  assert.equal(cli('verify',out,'--sha256','0'.repeat(64)).status,2)
  for(const name of Object.keys(verifyOutput(out).sha256)){
    const file=path.join(out,name),content=raw(name)
    fs.appendFileSync(file,' ')
    assert.throws(()=>verifyOutput(out),/checksum/)
    fs.writeFileSync(file,content)
  }
  assert.equal(raw('verdict.json').toString(),json(verdict(model)))
  assert.equal(raw('results.sarif').toString(),json(sarif(model)))
})
test('publication refuses linked outputs and concurrent writes without changing the previous release',t=>{
  const out=temp(t)
  const html=render(model)
  publish(out,model,html)
  const link=path.join(out,'linked')
  fs.symlinkSync(out,link)
  assert.throws(()=>publish(link,model,html),/symbolic/)
  const lock=path.join(out,'.invaria-publish')
  fs.mkdirSync(lock)
  assert.throws(()=>publish(out,model,html),/locked/)
  fs.rmdirSync(lock)
  assert.equal(verifyOutput(out).exit,1)
  fs.unlinkSync(path.join(out,'summary.md'))
  fs.symlinkSync(path.join(out,'model.json'),path.join(out,'summary.md'))
  assert.throws(()=>publish(out,model,html),/symbolic/)
  assert.throws(()=>verifyOutput(out),/symbolic/)
  assert.equal(fs.readFileSync(path.join(out,'model.json'),'utf8'),json(model))
})
test('a new publication cannot overwrite an existing site, foreign manifest or unrelated model',t=>{
  const out=temp(t)
  const html=render(model)
  for(const name of ['index.html','manifest.json','model.json','summary.md']){
    const file=path.join(out,name)
    fs.writeFileSync(file,'unrelated')
    assert.throws(()=>publish(out,model,html),/overwrite/)
    assert.equal(fs.readFileSync(file,'utf8'),'unrelated')
    fs.unlinkSync(file)
  }
  fs.writeFileSync(path.join(out,'model.json'),json(model))
  publish(out,model,html)
  publish(out,model,html)
  assert.equal(verifyOutput(out).exit,1)
})
test('oversized blobs fail consistently before parsing in Git and working tree modes',t=>{
  const dir=temp(t)
  const { commit }=repository(dir)
  const rev=commit('oversize',{[checkout]:'x'.repeat(limits.file+1)})
  for (const ref of [rev,undefined]) assert.throws(()=>snapshot(dir,ref),/exceeds 12 MiB/)
  fs.writeFileSync(path.join(dir,checkout),'')
  fs.writeFileSync(path.join(dir,'invaria.json'),' '.repeat(limits.config+1))
  assert.throws(()=>snapshot(dir),/configuration exceeds/)
})
test('large patches report omission while preserving the full source verdict and exact line',()=>{
  const many='// abc\n'.repeat(3000)+direct
  const m=review(base,{...base,sources:{...base.sources,[checkout]:many}})
  assert(m.pr.patches[0].omitted)
  assert.equal(m.pr.patches[0].afterHash,hash(many))
  assert.equal(m.diagnostics[0].line,3009)
  assert.equal(verdict(m).exit,1)
})
test('CLI rejects ambiguous flags and writes no artifacts into source directories',()=>{
  for (const args of [['check','--root',sample,'--root',sample],['scan','--out','x'],
    ['check','--format','html'],['check','--sha256','abc'],['check','--full'],['check','--model',''],
    ['check','--root',sample,'--out',path.join(sample,'src')]]) {
    const result=cli(...args)
    assert.equal(result.status,2)
    assert.equal(result.stdout,'')
  }
})
