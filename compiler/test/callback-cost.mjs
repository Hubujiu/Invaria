// Cost of reviewing actual repeated parser callbacks next to a trusted C
// inventory fixture. Upstream code is data. No upstream project is executed.
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import {spawnSync} from 'node:child_process'
import {encode} from 'gpt-tokenizer/encoding/o200k_base'
import {root} from './fixture.mjs'
import {compile} from '../model.mjs'
import {navigatorFor} from '../query.mjs'
import {snapshot,hash,json} from '../snapshot.mjs'

const work=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-callbacks-'))
try{
  const upstream=process.argv[2]
  const repo=path.join(work,'sample')
  fs.cpSync(path.join(root,'examples/polyglot/c'),repo,{recursive:true})
  fs.cpSync(path.join(upstream,'src'),path.join(repo,'src'),{recursive:true})
  fs.copyFileSync(path.join(upstream,'invaria.analysis.json'),path.join(repo,'invaria.analysis.json'))
  const policyFile=path.join(repo,'invaria.json')
  const policy=JSON.parse(fs.readFileSync(policyFile))
  policy.modules.parser=['src/src','src/bindings']
  fs.writeFileSync(policyFile,json(policy))
  const model=compile(snapshot(repo))
  assert(model.entities[0].paths[0])
  const target=path.join(work,'model.json')
  fs.writeFileSync(target,json(model))
  const nav=navigatorFor(model)
  function pages(options) {
    const result={pages:0,cliTokens:0,jsonTokens:0,rows:[]}
    let offset=0
    do{
      const page=nav.findings({...options,offset})
      const args=['compiler/cli.mjs','findings','--model',target,'--offset',String(offset)]
      if(options.groupCallbacks)args.push('--group-callbacks')
      if(options.related)args.push('--related',options.related)
      const cli=spawnSync(process.execPath,args,{cwd:root,encoding:'utf8',timeout:20000})
      assert.equal(cli.status,1,cli.stderr)
      assert.equal(cli.stdout,json(page))
      assert.equal(page.exit,1)
      assert(page.total>=page.rows.length)
      if(options.groupCallbacks)assert.equal(page.sites,model.diagnostics.length)
      result.pages++
      result.cliTokens+=encode(cli.stdout).length
      result.jsonTokens+=encode(JSON.stringify(page)).length
      result.rows.push(...page.rows)
      offset=page.next
    }while(offset!==undefined)
    result.count=result.rows.length
    return result
  }
  const {rows:all,...full}=pages({})
  const {rows:groups,...grouped}=pages({groupCallbacks:true})
  const biggest=groups.find(g=>g.contract?.name==='mark_end')
  assert.equal(biggest.count,284)
  assert.equal(grouped.count,4)
  assert.equal(full.count,289)
  const expanded=[]
  for(const group of groups){
    if(!group.contract){expanded.push(group.id);continue}
    const {rows}=pages({related:group.id})
    assert.equal(rows.length,group.count)
    for(const r of rows)assert.equal(nav.explain({id:r.id}).classification,'unknown')
    expanded.push(...rows.map(r=>r.id))
  }
  assert.deepEqual(expanded.sort(),all.map(r=>r.id).sort())
  assert.deepEqual(expanded,model.diagnostics.map(d=>d.id).sort())
  assert(grouped.cliTokens<full.cliTokens/10)
  const data={project:'examples/polyglot/c + tree-sitter-c release source subset',digest:model.digest,
    modelSHA256:hash(fs.readFileSync(target)),encoding:'o200k_base',pageSize:8,exit:1,
    full,grouped,expanded:expanded.length,groups}
  fs.writeFileSync(path.join(root,'output/holdout-native/callback-cost.json'),json(data))
  console.log('PASS callback grouping and complete expansion',JSON.stringify({full,grouped}))
}finally{fs.rmSync(work,{recursive:true,force:true})}
