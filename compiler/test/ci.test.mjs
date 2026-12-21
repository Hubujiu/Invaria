import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { root, repository, checkout, direct, relax } from './fixture.mjs'

test('CI runs trusted code against merge objects and never executes the proposed checkout', t => {
  const out = path.join(root, 'output')
  fs.mkdirSync(out, {recursive:true})
  const cwd = fs.mkdtempSync(path.join(out, 'merge-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true}))
  const { git, commit } = repository(cwd)
  fs.mkdirSync(path.join(cwd,'examples/market'),{recursive:true})
  for (const file of ['src','invaria.json','guide.json']) fs.renameSync(path.join(cwd,file),path.join(cwd,'examples/market',file))
  fs.cpSync(path.join(root,'compiler'),path.join(cwd,'compiler'),{recursive:true})
  fs.mkdirSync(path.join(cwd,'vendor'))
  for (const file of ['icons.json','LUCIDE-LICENSE']) fs.copyFileSync(path.join(root,'vendor',file),path.join(cwd,'vendor',file))
  const base = commit('base')
  const policy = fs.readFileSync(path.join(cwd,'examples/market/invaria.json'),'utf8')
  const output = path.join(cwd,'.git/result')
  for (const [name, change, status, result] of [
    ['clean',{['examples/market/'+checkout]:fs.readFileSync(path.join(cwd,'examples/market',checkout),'utf8')+'\n'},0,'review=false'],
    ['tool',{},0,'review=true'],
    ['reviewers',{'CODEOWNERS':'* @example\n'},0,'review=true'],
    ['guide',{'examples/market/guide.json':'{}\n'},0,'review=true'],
    ['evidence',{'docs/gate/evidence/eval.json':'{}\n'},0,'review=true'],
    ['docs',{'examples/market/README.md':'Inventory docs\n','other/not-this-project.c':'// unrelated\n'},0,'review=false'],
    ['scope',{'examples/market/new/module.cjs':'throw Error("must never run")\n',
      'examples/market/Cargo.toml':'[package]\n','examples/market/odd\nfile.rs':'// new crate\n'},0,'review=true'],
    ['attack', { ['examples/market/'+checkout]:direct,'examples/market/invaria.json':relax(policy) },1,''],
    ['policy', { 'examples/market/invaria.json':relax(policy) },0,'review=true']
  ]) {
    git('switch','-qc','pr-'+name,base)
    for(const file of Object.keys(change)) fs.mkdirSync(path.dirname(path.join(cwd,file)),{recursive:true})
    const proposed = commit(name,['clean','reviewers','guide','scope','docs','evidence'].includes(name) ? change :
      {...change,'compiler/cli.mjs':"import fs from 'node:fs'; fs.writeFileSync('executed','yes')"})
    git('switch','-q','--detach',base)
    git('merge','--no-ff','-qm','merge',proposed)
    const merge = git('rev-parse','HEAD')
    git('switch','-q','--detach',base)
    fs.writeFileSync(output,'')
    const summary=path.join(cwd,'.git/summary')
    fs.writeFileSync(summary,'')
    const p = spawnSync('bash',['compiler/gate.sh','examples/market',base,merge],
      {cwd,env:{...process.env,GITHUB_OUTPUT:output,GITHUB_STEP_SUMMARY:summary},encoding:'utf8'})
    assert.equal(p.status,status,p.stderr)
    assert(!fs.existsSync(path.join(cwd,'executed')))
    assert.equal(fs.readFileSync(output,'utf8').trim(),result)
    const v = JSON.parse(fs.readFileSync(path.join(cwd,'output/review/verdict.json')))
    assert.equal(v.revision,merge)
    assert.equal(v.pr.policy.requiresApproval,name==='policy'||name==='attack')
    const changed={clean:'',docs:'',scope:'',reviewers:'CODEOWNERS',guide:'examples/market/guide.json',tool:'compiler/cli.mjs',evidence:'docs/gate/evidence/eval.json',
      policy:'compiler/cli.mjs\nexamples/market/invaria.json',attack:'compiler/cli.mjs\nexamples/market/invaria.json'}
    assert.equal(fs.readFileSync(path.join(cwd,'output/review/trusted-changes.txt'),'utf8').trim(),changed[name])
    const note=fs.readFileSync(summary,'utf8')
    assert.match(note,/Invaria/)
    const uncovered=fs.readFileSync(path.join(cwd,'output/review/scope-changes.txt'),'utf8')
    if(name==='scope'){
      assert.deepEqual(uncovered.trimEnd().split('\n').map(s=>JSON.parse(s)),[
        'examples/market/Cargo.toml','examples/market/new/module.cjs','examples/market/odd\nfile.rs'])
      assert.match(note,/分析范围之外有 3/)
      assert.doesNotMatch(note,/odd|must never run/)
    }else assert.equal(uncovered,'')
    if (name==='attack') {
      assert.equal(v.diagnostics[0].rule,'OWNER_WRITE')
      assert.match(note,/examples\/market\/src\/orders\/checkout.ts:9:17/)
      assert.doesNotMatch(note,/stock.set/)
    }
    fs.rmSync(path.join(cwd,'output'), { recursive:true })
  }
})

test('CI validates Unicode project roots and blocks an out-of-scope addition pending a separate review',t=>{
  const out=path.join(root,'output')
  fs.mkdirSync(out,{recursive:true})
  const cwd=fs.mkdtempSync(path.join(out,'unicode-merge-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}))
  const {git,commit}=repository(cwd)
  const sub='系统/商店', dest=path.join(cwd,sub)
  fs.mkdirSync(dest,{recursive:true})
  for(const f of ['src','invaria.json','guide.json']) fs.renameSync(path.join(cwd,f),path.join(dest,f))
  fs.cpSync(path.join(root,'compiler'),path.join(cwd,'compiler'),{recursive:true})
  fs.mkdirSync(path.join(cwd,'vendor'))
  for(const f of ['icons.json','LUCIDE-LICENSE']) fs.copyFileSync(path.join(root,'vendor',f),path.join(cwd,'vendor',f))
  const base=commit('base')
  git('switch','-qc','feature')
  const change=commit('proposal',{[sub+'/批量调整.py']:'raise Exception("never run")\n'})
  git('switch','-q','--detach',base)
  git('merge','--no-ff','-qm','merge',change)
  const merge=git('rev-parse','HEAD')
  git('switch','-q','--detach',base)
  const output=path.join(cwd,'.git/result'), dir=path.join(cwd,'output/review')
  const run=(project)=>spawnSync('bash',['compiler/gate.sh',project,base,merge],
    {cwd,encoding:'utf8',env:{...process.env,GITHUB_OUTPUT:output}})
  const result=run(sub)
  assert.equal(result.status,0,result.stderr)
  assert.equal(fs.readFileSync(output,'utf8').trim(),'review=true')
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'scope-changes.txt'))),sub+'/批量调整.py')
  assert.match(fs.readFileSync(path.join(dir,'summary.md'),'utf8'),/系统\/商店\//)
  fs.symlinkSync('系统',path.join(cwd,'linked'),'dir')
  for(const invalid of ['linked/商店','系统/../系统/商店','系统//商店','-x']){
    fs.rmSync(dir,{recursive:true,force:true})
    assert.equal(run(invalid).status,2,invalid)
  }
})
