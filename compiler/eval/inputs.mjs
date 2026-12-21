// Content identity is shared by a developer checkout, the source ZIP and
// the base CI job reading a merge tree. No candidate program runs in CI.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { compare, hash, strictJSON } from '../snapshot.mjs'
import { release } from '../verdict.mjs'
import { policyFields } from '../architecture.mjs'
import { adapters } from '../facts.mjs'
import { ruleIds } from '../report.mjs'
import { capabilityCheck, sameMembers, validateReceipt } from './oracle.mjs'
import { readProbes } from './probes.mjs'
import { databaseCases } from './database-observations.mjs'

export const root=fileURLToPath(new URL('../../',import.meta.url))
export const archive='docs/gate/evidence/'
export const reviewed=archive+'eval.json'
const database=archive+'database-reports.json'
const folders=['compiler','examples/market','examples/polyglot','examples/boundaries','integrations/mcp','integrations/verifier']
const single=['.gitattributes','.gitignore','.github/workflows/invaria.yml','package.json','package-lock.json',
  'vendor/icons.json','vendor/LUCIDE-LICENSE',...['python','dispatch','python_flow','python_outcomes','python_routes']
    .map(k=>'skills/invaria-flow/scripts/facts_'+k+'.py')]
const ignored=file=>/(^|\/)(node_modules|__pycache__|\.git|\.invaria|\.DS_Store)(\/|$)|\.pyc$/.test(file)
const at=file=>path.join(root,file)
const config=(source,name)=>strictJSON(source.get(name).toString('utf8'),name)
export function localInputs() {
  const names=[]
  function visit(file) {
    if(ignored(file))return
    const stat=fs.lstatSync(at(file))
    if(stat.isDirectory())for(const f of fs.readdirSync(at(file)))visit(file+'/'+f)
    else {
      assert(stat.isFile(),'Expected regular file '+file)
      names.push(file)
    }
  }
  for(const name of [...single,...folders])visit(name)
  return {names,get:name=>fs.readFileSync(at(name))}
}

// Read only ordinary blobs, bounded before decompression. Never check out the
// candidate tree or use a compiler, SDK, hook or configuration from it.
function candidate(rev) {
  assert(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(rev),'Expected a full commit ID')
  const git=(args,input)=>execFileSync('git',['--no-replace-objects',...args],
    {cwd:root,input,timeout:60000,maxBuffer:80*1024*1024,env:{...process.env,GIT_NO_LAZY_FETCH:'1'}})
  const list=git(['ls-tree','-rlz',rev,'--',...folders,...single,archive])
  const items=[]
  let total=0
  for(const row of new TextDecoder('utf-8',{fatal:true}).decode(list).split('\0')) {
    if(!row)continue
    const match=/^100(?:644|755) blob ([0-9a-f]+) +(\d+)\t([^\n\r\t]+)$/.exec(row)
    assert(match,'Expected ordinary tracked evaluation inputs')
    const [,oid,n,name]=match
    if(ignored(name) || name.startsWith(archive) && ![database,reviewed].includes(name) && !name.endsWith('-runtime.json'))continue
    total+=Number(n)
    assert(items.length<10000 && total<=64*1024*1024,'Evaluation inputs too large')
    items.push({oid,size:Number(n),name})
  }
  const bytes=git(['cat-file','--batch'],items.map(({oid})=>oid+'\n').join(''))
  const blobs=new Map()
  let i=0
  for(const {oid,size,name} of items) {
    const header=oid+' blob '+size+'\n'
    assert.equal(bytes.toString('ascii',i,i+header.length),header)
    i+=header.length
    blobs.set(name,bytes.subarray(i,i+size))
    i+=size
    assert.equal(bytes[i++],10)
  }
  assert.equal(i,bytes.length)
  const names=[...blobs.keys()].filter(f=>!f.startsWith(archive))
  for(const name of single)assert(blobs.has(name),'Missing '+name)
  return {names,get:name=>{assert(blobs.has(name),'Missing '+name);return blobs.get(name)}}
}

export function identity(source) {
  const entries=source.names.slice().sort(compare).map(name=>{
    if(name!=='package.json')return [name,hash(source.get(name))]
    // The standalone source distribution omits the old UI scripts and gives
    // npm test a standalone default. Keep the entire Invaria script surface.
    const pack=config(source,name),keys=Object.keys(pack.scripts)
    assert(keys.includes('invaria'))
    pack.scripts=Object.fromEntries(keys.slice(keys.indexOf('invaria'))
      .filter(k=>k!=='test').map(k=>[k,pack.scripts[k]]))
    return [name,hash(JSON.stringify(pack))]
  })
  return {files:entries.length,sha256:hash(JSON.stringify(entries))}
}
function packages(source) {
  const versions={}
  for(const dir of ['','integrations/mcp/']){
    const pkg=dir+'package.json',lock=dir+'package-lock.json',data=config(source,lock)
    versions[pkg]=config(source,pkg).version
    versions[lock]=data.version
    versions[lock+' root']=data.packages[''].version
  }
  return versions
}

// Verify the concrete fixtures even for a proposed Git tree. Only read data
// from the candidate, never import its JavaScript or execute its commands.
export function checkFixtures(names,manifest,stock) {
  const available=new Set(names)
  const roots=new Map()
  for(const name of names) {
    const path=/^(examples\/(?:polyglot|boundaries)\/([^/]+))\//.exec(name)
    if(!path || path[2]==='mixed')continue
    const [,root,key]=path
    assert(!roots.has(key)||roots.get(key)===root,'Ambiguous project '+key)
    roots.set(key,root)
  }
  const projects=[...roots.keys()]
  sameMembers('projects',projects,Object.keys(manifest.projects))
  sameMembers('stock fixtures',stock,Object.keys(manifest.stock))
  for(const [key,root] of roots) {
    const {file,entry,write}=manifest.projects[key]
    const client=file.includes('/')?file:'src/orders/'+file
    const src=location=>'src/inventory/'+location.replace(/:\d+(?::\d+)?$/,'')
    for(const part of ['invaria.json',client,src(entry),src(write)])
      assert(available.has(root+'/'+part),'Missing fixture '+root+'/'+part)
  }
  return projects
}

export function context(rev) {
  const source=rev?candidate(rev):localInputs()
  const manifest=config(source,'compiler/eval/manifest.json')
  assert.equal(manifest.schema,2,'Unknown evaluation schema')
  assert.match(manifest.release,/^\d+\.\d+\.\d+$/,'Expected a versioned evaluation')
  const versions=packages(source)
  for(const [key,value] of Object.entries(versions))assert.equal(value,manifest.release,'Version drift in '+key)
  manifest.languageProbes=readProbes(manifest.languageProbes??{},source)
  const stock=Object.keys(config(source,'compiler/eval/stock/receipts.json').observations)
  const projects=checkFixtures(source.names,manifest,stock)
  if(!rev) {
    const run=arg=>execFileSync(process.execPath,[at('compiler/cli.mjs'),arg],{cwd:root,encoding:'utf8'})
    const commands=[...run('--help').matchAll(/^  ([a-z][\w-]*) +/gm)].map(m=>m[1])
    capabilityCheck(manifest,{versions:{...versions,compiler:release,cli:run('--version').trim().replace(/^Invaria /,'')},
      adapters,policyFields,rules:ruleIds,commands,projects,stock})
  }
  const db=config(source,database)
  const groups=Object.create(null)
  for(const [name,{file,sha256}] of Object.entries(db.suites)){
    assert(/^[a-z0-9-]+-runtime\.json$/.test(file))
    assert.equal(hash(source.get(archive+file)),sha256,'Stale archived DB evidence '+file)
    groups[name]=config(source,archive+file).records
  }
  assert.deepEqual(Object.keys(groups).sort(),[...manifest.databaseSuites].sort(),'Database coverage changed')
  const cohortFile='compiler/eval/database-baseline.json'
  const baseline=config(source,cohortFile)
  const baselineHash=hash(JSON.stringify(baseline))
  const {expected,runtime,cohort}=databaseCases(baseline,groups,db.totals,db.suites)
  manifest.observations=expected
  manifest.runtime=runtime
  const measurements={...db.totals,cohort}
  const inputs={...identity(source),manifest:hash(source.get('compiler/eval/manifest.json')),database:hash(source.get(database))}
  return {manifest,inputs,baselineHash,database:measurements,verify:()=>validateReceipt(config(source,reviewed),manifest,inputs,measurements)}
}
