import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { repository, root } from './fixture.mjs'
import { variations } from './variations.mjs'
import { json } from '../snapshot.mjs'

test('trusted base alone checks a foreign state, ignores candidate toolchain, and requires separate approval',t=>{
  const out = path.join(root,'output')
  fs.mkdirSync(out,{recursive:true})
  const cwd = fs.mkdtempSync(path.join(out,'native-merge-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true}))
  const {git, commit} = repository(cwd,path.join(root,'examples/polyglot/interop'))
  const read = rel=>fs.readFileSync(path.join(cwd,rel),'utf8')
  const policy = JSON.parse(read('invaria.json'))
  policy.modules.inventory = [policy.modules.inventory, policy.modules.orders]
  delete policy.modules.orders
  fs.cpSync(path.join(root,'compiler'),path.join(cwd,'compiler'),{recursive:true})
  fs.mkdirSync(path.join(cwd,'vendor'))
  for (const file of ['icons.json','LUCIDE-LICENSE']) fs.copyFileSync(path.join(root,'vendor',file),path.join(cwd,'vendor',file))
  const file = 'src/orders/checkout.rs'
  const direct = variations('interop',read(file)).direct
  const base = commit('base')
  const output = path.join(cwd,'.git/result')
  for(const [name,attack] of [['tool',false],['both',true]]) {
    git('switch','-qc','pr-'+name,base)
    const changed = {
      'compiler/adapters/extra/adapter.py':'raise SystemExit("candidate analyzer executed")',
      'compiler/adapters/analysis.lock':'untrusted',
      'compiler/adapters/headers.lock':'untrusted',
      'compiler/setup.py':'raise SystemExit("candidate installer executed")',
      'compiler/abi.mjs':'throw Error("candidate linker executed")',
      'build.rs':'compile_error!("untrusted project build")'
    }
    if(attack) Object.assign(changed,{[file]:direct,'invaria.json':json(policy)})
    const head = commit(name,changed)
    git('switch','-q','--detach',base)
    git('merge','--no-ff','-qm','synthetic merge',head)
    const merge = git('rev-parse','HEAD')
    git('switch','-q','--detach',base)
    fs.symlinkSync(path.join(root,'.invaria'),path.join(cwd,'.invaria'),'dir')
    fs.writeFileSync(output,'')
    const r = spawnSync('bash',['compiler/gate.sh','.',base,merge],{
      cwd,env:{...process.env,GITHUB_OUTPUT:output,INVARIA_AEL:'/missing',INVARIA_CBM:'/missing'},
      encoding:'utf8',timeout:60000
    })
    assert.equal(r.status,attack?1:0,r.stderr)
    assert.equal(read('.git/result').trim(),attack?'':'review=true')
    assert.match(read('output/review/trusted-changes.txt'),/compiler\/adapters\/analysis.lock/)
    const result=JSON.parse(read('output/review/verdict.json'))
    assert.equal(result.revision,merge)
    assert.equal(result.exit,attack?1:0)
    if(attack) {
      assert.deepEqual(result.diagnostics.map(d=>[d.rule,d.file,d.line]),[['OWNER_WRITE',file,10]])
      assert(result.pr.policy.requiresApproval)
      assert.deepEqual(result.pr.policy.candidate,[])
    }
    fs.unlinkSync(path.join(cwd,'.invaria'))
    fs.rmSync(path.join(cwd,'output'),{recursive:true})
  }
})
