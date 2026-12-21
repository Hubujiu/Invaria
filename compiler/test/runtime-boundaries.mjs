// Runtime oracles for reviewed, fixed fixtures only. The gate never performs
// this work. No alternate project root, untrusted revision or code is accepted.
import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {compile} from '../model.mjs'
import {json} from '../snapshot.mjs'
import {root} from './fixture.mjs'
import {checkedSource,checkGate,definePrograms} from './boundary-programs.mjs'
import measured from '../eval/runtime/probe-program.json' with {type:'json'}

const cases=[]
function lab(t,input) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-runtime-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}))
  const run=(program,args=[],env={})=>execFileSync(program,args,{
    cwd,encoding:'utf8',timeout:90000,env:{...process.env,...env}
  }).trim()
  function save(f,text) {
    const target=path.join(cwd,f)
    fs.mkdirSync(path.dirname(target),{recursive:true})
    fs.writeFileSync(target,text)
  }
  function check(id,sources,execute,expected=1) {
    const snapshot={...input,sources}
    const sourceSHA256=checkedSource(snapshot)
    const m=compile(snapshot)
    checkGate(id,m,expected)
    for(const [f,text] of Object.entries(sources))save(f,text)
    const observed=execute(m)
    assert.deepEqual({sourceSHA256,runtime:[observed]},measured[id],id+' measurement drift')
    const site=m.diagnostics.map(d=>[d.variant??'default',d.rule,d.file,d.line,d.column])
    cases.push({case:id,sourceSHA256,observed,site})
    console.log(id,observed)
  }
  return {run,save,check,cwd}
}

definePrograms(test,lab)

after(()=>{
  if(process.execArgv.some(arg=>/^--test-(?:name|skip)-pattern/.test(arg)))return
  assert.deepEqual(cases.map(c=>c.case).sort(),Object.keys(measured).sort(),'Incomplete language runtime evidence')
  const out=path.join(root,'output/boundary')
  fs.mkdirSync(out,{recursive:true})
  fs.writeFileSync(path.join(out,'language-runtime.json'),json({node:process.version,cases}))
})
