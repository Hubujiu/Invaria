import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { root, repository, relax } from './fixture.mjs'
import { json } from '../snapshot.mjs'
import { goExecutable } from '../adapters/native.mjs'

test('multi-project gate combines approvals, blocks a later violation and never executes a proposed front end', t=>{
  const out = path.join(root,'output')
  fs.mkdirSync(out,{recursive:true})
  const cwd = fs.mkdtempSync(path.join(out,'multi-merge-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true}))
  const {git,commit} = repository(cwd)
  const mixed = 'examples/polyglot/mixed'
  for(const dir of [mixed,'compiler']) fs.cpSync(path.join(root,dir),path.join(cwd,dir),{recursive:true})
  const python='skills/invaria-flow/scripts/'
  for(const file of ['vendor/icons.json','vendor/LUCIDE-LICENSE',...['facts_python','facts_dispatch','facts_python_flow',
    'facts_python_outcomes','facts_python_routes'].map(name=>python+name+'.py')]) {
    fs.mkdirSync(path.dirname(path.join(cwd,file)),{recursive:true})
    fs.copyFileSync(path.join(root,file),path.join(cwd,file))
  }
  const base = commit('base')
  const read = file=>fs.readFileSync(path.join(cwd,file),'utf8')
  const policy = JSON.parse(read(mixed+'/invaria.json'))
  policy.modules.returns = [policy.modules.returns,policy.modules.orders]
  delete policy.modules.orders
  const source = mixed+'/src/orders/returning.py'
  const output=path.join(cwd,'.git/check-result')
  for(const attack of [false,true]){
    const name=attack?'attack':'policy'
    git('switch','-qc','pr-'+name,base)
    const change={
      'invaria.json':relax(read('invaria.json')),
      'compiler/adapters/python_adapter.py':'raise RuntimeError("untrusted adapter executed")',
      'compiler/adapters/JavaAdapter.java':'class Bad { }',
      'compiler/adapters/go/main.go':'invalid package',
      [python+'facts_python.py']:'raise RuntimeError("untrusted helper executed")'
    }
    if(attack){
      change[mixed+'/invaria.json']=json(policy)
      change[source]='from ledger.quarantine import Returned\n'+read(source).replace('    return','    Returned[sku] = 0\n    return')
    }
    const head=commit(name,change)
    git('switch','-q','--detach',base)
    git('merge','--no-ff','-qm','synthetic merge',head)
    const merge=git('rev-parse','HEAD')
    git('switch','-q','--detach',base)
    fs.writeFileSync(output,'')
    const p=spawnSync('bash',['compiler/gate.sh','.',base,merge,mixed],{
      cwd,env:{...process.env,INVARIA_GO:goExecutable(),GITHUB_OUTPUT:output},encoding:'utf8'
    })
    assert.equal(p.status,attack?1:0,p.stderr)
    assert.equal(read('.git/check-result').trim(),attack?'':'review=true')
    assert.equal(JSON.parse(read('output/review/0-./verdict.json')).exit,3)
    const v=JSON.parse(read('output/review/1-mixed/verdict.json'))
    assert.equal(v.revision,merge)
    assert.equal(v.exit,attack?1:0)
    if(attack){
      assert(v.pr.policy.requiresApproval)
      assert.deepEqual(v.pr.policy.candidate,[])
      assert.deepEqual(v.diagnostics.map(d=>[d.rule,d.entity]),[['OWNER_WRITE','quarantine']])
    }
    fs.rmSync(path.join(cwd,'output'),{recursive:true})
  }
})
