import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, dirname, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { hash } from '../../src/util.mjs'
import cases from './cases.json' with {type:'json'}

const root = resolve(import.meta.dirname,'../..')
const file = name=>'src/'+name+'.js'
const line = (name,dep)=>{
  if (dep==='dynamic') return 'import(unknown)'
  if (dep==='syntax') return 'function {'
  const request = dep==='unresolved' ? 'external' : dep.startsWith('@') ? dep : relative(dirname(file(name)),file(dep))
  return "import '"+(dep.includes('/') && !request.startsWith('.') ? './' : '')+request+"'"
}

export function fixture(c) {
  const files = {
    'ui/start':['app/service'],'app/service':['domain/api'],'domain/api':['domain/store'],'domain/store':[]
  }
  if (c.edit) {
    const [name,requests] = c.edit.split(':')
    files[name] = requests.split(',')
  }
  const modules = {domain:'src/domain',app:'src/app',ui:'src/ui'}
  if (c.omit) delete modules[c.omit]
  if (c.overlap) modules.duplicate = 'src/domain/store.js'
  const kind = c.rule, policy = {schema:4,domain:'src/**',modules}
  const rules = {
    onlyImports:{from:'src/ui/**',allow:['src/app/**']},
    layers:{order:[['domain'],['app'],['ui']],adjacent:c.adjacent ?? false},
    forbidDependency:{from:'domain',to:'app'},
    entrypoints:{module:'domain',paths:[file('domain/api'),...(c.missingEntry ? [file('domain/old')] : [])]},
    ownerWrite:{entity:'stock'},noCycles:{}
  }
  if (kind==='forbidImports') policy.forbidImports = {probe:{from:'src/ui/**',to:'src/domain/**'}}
  else if (kind!=='none') policy.rules = [{kind,id:'probe',...rules[kind]}]
  if (c.profiles) {
    const profile = target=>({aliases:{'@port':file(target)}})
    policy.variants = {default:profile(c.profiles==='unbound'?'app/missing':'app/service')}
    if (c.profiles==='both') policy.variants.mobile = profile('domain/store')
    if (['both','missing'].includes(c.profiles)) policy.requiredVariants = ['mobile','default']
  }
  const sources = Object.entries(files).map(([name,requests])=>[file(name),[
    ...requests.map(d=>line(name,d)),'export function run() { return 1 }',''
  ].join('\n')])
  return {files:c.empty ? {} : Object.fromEntries(sources),policy:kind==='none' ? null : policy}
}

export function score(c,r) {
  assert.equal(r.truth,c.truth)
  const gaps = [...r.gaps,...r.rules.flatMap(x=>x.gaps)]
  if (c.gap) assert(gaps.some(g=>g.reason===c.gap),JSON.stringify({c,gaps}))
  assert.equal(r.rules.length,c.rule==='none'?0:['missing','both'].includes(c.profiles)?2:1)
  const hits = r.rules.flatMap(x=>x.witnesses.map(w=>({...w,variant:x.variant})))
  if (c.site) {
    assert(hits.some(w=>w.file===file(c.site) && w.span[0]===1 && w.variant===(c.variant ?? 'default')))
    assert(hits.every(w=>w.id && w.digest && w.target))
  } else assert.deepEqual(hits,[])
  for (const rule of r.rules) {
    assert.equal(rule.ruleId,'probe')
    assert.equal(rule.kind,c.rule)
    assert.equal(rule.truth,rule.variant==='default' && r.rules.length===2 ? 'TRUE':c.truth)
  }
}

export function run(repeats=30) {
  assert(Number.isSafeInteger(repeats) && repeats>0)
  const dir = fs.mkdtempSync(join(tmpdir(),'invaria-rules-'))
  const results = []
  try {
    for (const [id,c] of cases.entries()) {
      const {files,policy} = fixture(c)
      const trust = join(dir,'trusted')
      fs.writeFileSync(trust,JSON.stringify(policy),{mode:0o600})
      let prior
      for (let i=0;i<repeats;i++) {
        const pair = id+'-'+Math.floor(i/2)
        const repo=join(dir,'repo'+pair), state=join(dir,'state'+pair)
        fs.mkdirSync(repo,{recursive:true})
        const rows = Object.entries(files)
        for (const [name,text] of i%4<2 ? rows : rows.reverse()) {
          fs.mkdirSync(dirname(join(repo,name)),{recursive:true})
          fs.writeFileSync(join(repo,name),text)
        }
        const cmd=[process.env.CANDIDATE ?? join(root,'src/cli.mjs'),'check','--root',repo,'--state',state]
        if (policy) cmd.push('--policy',trust)
        const env={...process.env}
        if ([1,2].includes(i%4)) env.CI='true'
        else delete env.CI
        const {status,stdout,stderr}=spawnSync(process.execPath,cmd,{encoding:'utf8',env,timeout:30000})
        assert.equal(status,{TRUE:0,FALSE:1,UNKNOWN:3}[c.truth],JSON.stringify({c,stdout,stderr}))
        assert.equal(stderr,'')
        score(c,JSON.parse(stdout))
        if (prior!==undefined) assert.equal(stdout,prior)
        prior = stdout
      }
      if (process.env.M3_RAW_GATES) {
        fs.mkdirSync(process.env.M3_RAW_GATES,{recursive:true})
        fs.writeFileSync(join(process.env.M3_RAW_GATES,id+'.json'),prior,{flag:'wx'})
      }
      results.push({id,rule:c.rule,truth:c.truth,sha256:hash(prior)})
    }
    return {cases:results.length,repeats,processes:results.length*repeats,
      counts:Object.fromEntries(['TRUE','FALSE','UNKNOWN'].map(v=>[v,results.filter(r=>r.truth===v).length])),results}
  } finally { fs.rmSync(dir,{recursive:true,force:true}) }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  console.log(JSON.stringify(run(process.argv[2] ? Number(process.argv[2]):30),null,2))
}
