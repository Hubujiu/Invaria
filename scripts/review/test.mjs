// Run against trusted acceptance outputs. Mutate only an isolated copy.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

test('review archive is reproducible, create-only, and rejects stale evidence',t=>{
  const root=fileURLToPath(new URL('../../',import.meta.url))
  const work=fs.mkdtempSync(path.join(os.tmpdir(),'review-'))
  t.after(()=>fs.rmSync(work,{force:true,recursive:true}))
  const at=f=>path.join(work,f)
  const artifact='Invaria-review.html'
  const inputs=['scripts/review/build.mjs','scripts/review/shell.html','package.json',
    'output/Invaria-16.html','output/eval/result.json','output/eval/index.html',
    'output/accept/report.json','output/accept/relaxed/model.json']
  const terminal='scripts/releases/0.6.0/reader-tokens.json'
  const order='output/extended/warehouse/'
  inputs.push(terminal,order+'good/model.json',order+'report.json')
  for(const file of fs.readdirSync(path.join(root,order))){
    if(file.endsWith('.txt'))inputs.push(order+file)
  }
  for(const name of ['report','run','eval','market-comparison'])inputs.push('docs/gate/evidence/'+name+'.json')
  for(const id of ['good','pr','fixed','unknown','relaxed','review']){
    for(const name of ['index.html','verdict.json'])inputs.push('output/accept/'+id+'/'+name)
  }
  for(const file of inputs){
    fs.mkdirSync(path.dirname(at(file)),{recursive:true})
    fs.copyFileSync(path.join(root,file),at(file))
  }
  function build(name,expected,...flags){
    const r=spawnSync(process.execPath,['scripts/review/build.mjs',name,...flags],
      {cwd:work,encoding:'utf8',timeout:30000})
    assert.ifError(r.error)
    if(expected){
      assert.equal(r.status,1)
      assert.match(r.stderr,expected)
    }else assert.equal(r.status,0,r.stderr)
  }
  const run=(expected,...flags)=>build(artifact,expected,...flags)
  build('trial.html',/Output path must end in Invaria-review.html/)
  assert(!fs.existsSync(at('trial.html')))
  run()
  run(null,'--check')
  run(/EEXIST/)
  fs.appendFileSync(at(artifact),'\n')
  run(/Stale review page/,'--check')
  fs.unlinkSync(at(artifact))
  for(const file of ['output/accept/pr/index.html','output/Invaria-16.html','output/eval/index.html']){
    fs.appendFileSync(at(file),'\n')
    run(/Report mismatch/)
    assert(!fs.existsSync(at(artifact)))
    fs.copyFileSync(path.join(root,file),at(file))
  }
  for(const [file,reason] of [['good/model.json',/Stale terminal model/],['bulk.txt',/Stale terminal route/]]){
    fs.appendFileSync(at(order+file),' ')
    run(reason)
    assert(!fs.existsSync(at(artifact)))
    fs.copyFileSync(path.join(root,order+file),at(order+file))
  }
  const altered=JSON.parse(fs.readFileSync(at(terminal)))
  altered.tasks[0].find.commandTokens++
  fs.writeFileSync(at(terminal),JSON.stringify(altered))
  run(/Terminal token total changed/)
  assert(!fs.existsSync(at(artifact)))
  fs.copyFileSync(path.join(root,terminal),at(terminal))
  const report='output/accept/report.json'
  const snapshot=JSON.parse(fs.readFileSync(at(report)))
  for(const [patch,reason] of [
    [{node:'v24.0.0-test'},/Reviewed report requires Node.js/],
    [{isolated:false},/Inventory acceptance report differs/]
  ]){
    fs.writeFileSync(at(report),JSON.stringify({...snapshot,...patch}))
    run(reason)
    assert(!fs.existsSync(at(artifact)))
  }
  fs.copyFileSync(path.join(root,report),at(report))
  fs.writeFileSync(at('output/eval/failure.json'),'{}')
  run(/Outstanding evaluation failure/)
  assert(!fs.existsSync(at(artifact)))
})
