// Independent verification of the distributed Git objects and published checksums.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync,execFileSync } from 'node:child_process'
import { root } from './fixture.mjs'
import { hash } from '../snapshot.mjs'
import histories from './histories.json' with { type: 'json' }

const dir = path.join(root,'docs/gate/evidence')
const read = name => JSON.parse(fs.readFileSync(path.join(dir,name+'.json')))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'invaria-replay-'))
let total = 0
try {
  const projects = { market:read('report'),...read('multi-report').languages,mixed:read('mixed-report'),
    ...read('extended-report').languages,warehouse:read('warehouse-report'),...read('boundary-report').languages }
  for(const [id,h] of Object.entries(histories)){
    const report=JSON.parse(fs.readFileSync(path.join(dir,h.archive)))
    projects[id]=h.key?report[h.key]:report
  }
  for (const [name, report] of Object.entries(projects)) {
    const repo = path.join(tmp,name)
    const h=histories[name], prefix=h?.prefix??''
    const bundle=path.join(dir,h&&!h.key?h.bundle:name+'.bundle')
    if(h)assert.equal(hash(fs.readFileSync(bundle)),report.bundle)
    execFileSync('git',['clone','--quiet','--branch','main',bundle,repo],{
      env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1'}
    })
    const scenarios=h?Object.keys(h.states).map(key=>[
      prefix+key,key==='good'?null:prefix+(h.bases?.[key]??'good'),prefix+(h.heads?.[key]??key)
    ]):[['pr','good','bad'],['relaxed','bad','relaxed']]
    for (const [scenario,base,head] of scenarios) {
      const expected=report.results.find(x=>x.name===scenario)
      if(!expected) {
        assert(scenario==='relaxed' && ['mixed','warehouse'].includes(name))
        continue
      }
      const out=path.join(tmp,'result',name,scenario)
      const args=base?['pr','--base',base]:['check']
      const r=spawnSync(process.execPath,[path.join(root,'compiler/cli.mjs'),...args,'--root',repo,
        '--head',head,'--out',out],{timeout:180000})
      assert.equal(r.status,expected.exit,name+' '+r.stderr)
      assert.equal(r.stderr.toString(),'')
      assert.equal(hash(r.stdout),expected.stdout,name+' stdout')
      for(const file of ['model.json','index.html','verdict.json','manifest.json','summary.md','results.sarif'])
        assert.equal(hash(fs.readFileSync(path.join(out,file))),expected[file],name+' '+file)
      total++
      console.log('PASS',name,base?base+'..'+head:head,'exit',r.status,'stdout and six artifacts identical')
    }
  }
  assert.equal(total,81)
  console.log(Object.keys(projects).length,'repositories,',total,'independent comparisons')
} finally { fs.rmSync(tmp,{recursive:true,force:true}) }
