// Execute only this repository's fixed and reviewed C++ controller. The
// signing key does not exist while either binary is running.
import assert from 'node:assert/strict'
import {generateKeyPairSync} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {specimen,builds,program,test,trustedNative} from '../eval/stock/native.mjs'
import {signObservation} from '../../integrations/verifier/sign.mjs'
import {contractManifest} from '../contracts.mjs'
import {compile} from '../model.mjs'
import {json} from '../snapshot.mjs'

assert(process.argv.length===2 || process.argv.length===3 && process.argv[2]==='--issue')
const issue=process.argv[2]==='--issue'
function observe(changed,variant) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-build-'))
  try {
    const run=(bin,args)=>execFileSync(bin,args,{cwd,encoding:'utf8',timeout:60000,env:{PATH:process.env.PATH,LC_ALL:'C'}}).trim()
    const {sources}=specimen('not-a-key',changed)
    const code={...sources,[test]:program}
    for(const [file,body] of Object.entries(code)){
      fs.mkdirSync(path.dirname(path.join(cwd,file)),{recursive:true})
      fs.writeFileSync(path.join(cwd,file),body,{flag:'wx'})
    }
    const objects=[]
    for(const f of Object.keys(code).sort().filter(f=>/\.c(pp)?$/.test(f))){
      const cpp=f.endsWith('.cpp'),out=objects.length+'.o'
      run(cpp?'c++':'cc',[cpp?'-std=c++17':'-std=c17','-DFAST='+Number(variant==='fast'),
        '-Werror','-Wall','-c',f,'-o',out])
      objects.push(out)
    }
    run('c++',[...objects,'-o','balance'])
    const output=run('./balance',[])
    assert.match(output,/^12 1 (?:8|9)$/)
    const [initial,accepted,remaining]=output.split(' ').map(Number)
    assert.equal(remaining,changed&&variant==='fast'?8:9)
    return {initial,accepted,remaining,results:{accepted:accepted===1?'pass':'fail',quantity:remaining===9?'pass':'fail'}}
  } finally {fs.rmSync(cwd,{recursive:true,force:true})}
}
const observations={}
for(const scenario of ['good','changed']) {
  observations[scenario]=Object.fromEntries(builds.map(v=>[v,observe(scenario==='changed',v)]))
}
if(issue) {
  // Explicit fixture maintenance only. No candidate inputs or persisted key.
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const authority=publicKey.export({type:'spki',format:'der'}).toString('base64')
  const proofs={}
  for(const [id,observed] of Object.entries(observations)){
    const m=contractManifest(compile(specimen(authority,id==='changed')))
    for(const variant of builds) {
      const request=[m,...m.variants].find(x=>x.variant===variant)
      const subject=request.contracts[0].verification.subject
      const {remaining,results}=observed[variant]
      const signed=signObservation(m,{contract:'balance',subject,variant,results,measurements:{quantity:[9,remaining]}},privateKey)
      assert(!Object.hasOwn(proofs,subject))
      Object.assign(proofs,signed)
    }
  }
  process.stdout.write(json({authority,observations,proofs}))
}else{
  const archive=trustedNative()
  assert.deepEqual(observations,archive.observations)
  for(const [id,observed] of Object.entries(observations)) {
    const model=compile(archive.build(id==='changed'))
    assert.deepEqual(model.diagnostics.map(d=>[d.variant,d.rule]),id==='changed'?[['fast','TEST_FAILED']]:[])
    for(const {variant,contracts} of [model,...model.variants]) {
      const v=contracts[0].verification
      assert.equal(v.variant,variant)
      assert.deepEqual(v.results,Object.values(observed[variant].results))
      assert.deepEqual(v.measurements,[null,[9,observed[variant].remaining]])
      console.log('PASS C/C++ Reserve',id,variant,observed[variant].initial,'→',observed[variant].remaining,v.state)
    }
  }
}
