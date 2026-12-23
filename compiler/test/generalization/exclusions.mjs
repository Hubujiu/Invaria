// Retrospective, read-only audit. Keep the original population, labels and
// whole-entry predictions separate from the new resource-specific question.
import assert from 'node:assert/strict'
import {existsSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {isDeepStrictEqual,parseArgs} from 'node:util'
import {digest,group,json} from '../../core/util.mjs'
import {overlay,targets} from '../../core/overlay.mjs'
import {deriveL3} from '../../model/projection.mjs'
import {effects} from '../../model/navigation.mjs'
import {references} from './independent/verify.mjs'
import {predictions} from './predict.mjs'
import {population,checkBatch} from './population.mjs'
import {manifestReader} from './sources.mjs'
import {batches} from './records.mjs'
import {evidence,read,score} from './score.mjs'
import {binding} from './storage-score.mjs'

const directions=['read','write']
const by=(rows,key,fn)=>Object.fromEntries([...group(rows,key)].map(([k,v])=>[k,fn(v)]))
const tally=(rows,key)=>by(rows,key,list=>list.length)

// Reuse the production update expansion and deferred projection. The census
// has no policy, decisions or providers. No annotation enters this graph.
function project(facts) {
  const model=overlay(facts,new Map(),targets(facts))
  for (const u of model.uncertainties) u.targetModules=[]
  return deriveL3({...model,modules:[],entities:[],dependencies:[],diagnostics:[],reasoning:{summary:{}}},facts)
}

function queryFor(source,batch,details,facts,options) {
  const prefix=Object.keys(source.project.files).every(s=>s.startsWith('src/'))?'':'src/'
  const p=project(facts)
  // A dump from another run cannot substantiate this entry's baseline.
  const replay=predictions(facts,source.sites,prefix,p,{},options)
  const address=s=>[s.file.slice(prefix.length),s.line,s.column,s.name]
  const at=a=>p.symbols.filter(s=>s.file===prefix+a[0] && isDeepStrictEqual(address(s),a))
  const choices=new Map()
  for (const [name,loc] of Object.entries(source.locations)) {
    const {storage}=source.definitions[name]
    const match=d=>binding(d.address,storage,loc,details)==='target'
    choices.set(name,details.declarations.filter(match).map(d=>d.address))
  }
  return ({site,resource,metric:kind})=>{
    const row=batch.rows[site]
    if (!row.declaration) return {skip:'unmatchedEntry'}
    if (row.truncated || row.deferredTruncated || row.unmatchedReturns) return {skip:'incompleteSearch'}
    if (!isDeepStrictEqual(row,replay[site])) return {skip:'predictionMismatch'}
    const starts=at(row.declaration).filter(s=>s.kind==='function')
    if (starts.length!==1) return {skip:'unmatchedEntry'}
    const locations=source.locations[resource]
    const addresses=choices.get(resource)
    if (!addresses.length) return {skip:'missingDeclaration'}
    // A single modeled address may be only one of several reference locations.
    if (locations.declarations.length!==1 || addresses.length!==1) return {skip:'multipleDeclarations'}
    const [a]=addresses
    const shared=source.primary.some(r=>r.site===site && r.resource!==resource &&
      choices.get(r.resource).some(other=>isDeepStrictEqual(other,a)))
    const matches=at(a).filter(s=>['state','resource'].includes(s.kind))
    if (shared || matches.length!==1) return {skip:'ambiguousDeclaration'}
    const args={start:starts[0].id,binding:matches[0].id,kind,limit:1}
    const result=effects(p,{...args,view:'possible'})
    if (result.truncated || result.possibleTruncated) return {skip:'incompleteSearch'}
    const {truth,staticTruth,complete,staticComplete,counts,exclusions}=result
    const excluded=staticTruth==='false'
    const conflict=truth!==staticTruth || complete!==staticComplete || counts.assumptions ||
      excluded && (!staticComplete || counts.possible || counts.confirmed) ||
      !excluded && staticComplete && !counts.confirmed
    return {start:args.start,binding:args.binding,staticTruth,excluded,possible:!!counts.possible,
      ...(exclusions && {exclusions}),...(conflict && {conflict:true})}
  }
}

// Keep failed rows in every denominator. A failed query has no negative answer.
export function auditProject(source,batch,details,scored,load,options={}) {
  const {repo}=source.project
  const failed=e=>({skip:'error',message:e.message})
  let query,problem,factsDigest
  try {
    const facts=load()
    factsDigest=digest(facts)
    if (batch.errors.length || facts.parseErrors.length) problem={skip:'parseError'}
    else query=queryFor(source,batch,details,facts,options)
  } catch (e) { problem=failed(e) }
  const rows=[]
  for (const item of scored.items) {
    const {metric:kind,site,resource,truth,result,complete}=item
    if (!directions.includes(kind)) continue
    let answer=problem
    try { answer??=query(item) } catch (e) { answer=failed(e) }
    rows.push({repo,site,resource,kind,truth,prior:!!complete && result==='absent',...answer})
  }
  assert.equal(rows.length,source.primary.length*2,repo)
  return {repo,factsDigest,rows}
}

function totals(rows) {
  const count=fn=>rows.filter(fn).length
  return {total:rows.length,prior:count(r=>r.prior),priorSkipped:count(r=>r.prior && r.skip),
    skipped:tally(rows.filter(r=>r.skip),r=>r.skip),
    confirmed:count(r=>r.staticTruth==='true'),candidate:count(r=>r.staticTruth==='unknown' && r.possible),
    open:count(r=>r.staticTruth==='unknown' && !r.possible),excluded:count(r=>r.excluded),
    added:count(r=>r.excluded && !r.prior),lost:count(r=>r.prior && !r.skip && !r.excluded)}
}

export function summarize(rows) {
  const gains=list=>by(list,r=>r.kind,items=>items.filter(r=>r.truth==='no' && r.excluded && !r.prior).length)
  const changed=rows.filter(r=>r.conflict || r.message || r.skip==='predictionMismatch' ||
    r.excluded && (!r.prior || r.truth==='yes') || r.prior && !r.skip && !r.excluded)
  return {total:rows.length,digest:digest(rows),
    byDirection:by(rows,r=>r.kind,list=>by(list,r=>r.truth,totals)),
    addedNegatives:{byBatch:by(rows,r=>r.batch,gains),byLanguage:by(rows,r=>r.language,gains)},
    conflicts:rows.filter(r=>r.conflict).length,changed}
}

function auditBatch({id,data,resourcesOnly},root,holdoutFacts) {
  const holdout=id==='holdout'
  const folder=holdout ? root : join(root,id)
  const load=name=>read(join(folder,name+'.json'))
  const receipt=load('predictions'), metadata=load('metadata')
  assert.equal(metadata.predictions,digest(receipt))
  const sources=holdout ? population(data,true) : references(data,!!resourcesOnly)
  const original=holdout ? manifestReader(data)('counts.json') : score(receipt,metadata,undefined,data,!!resourcesOnly)
  const resources=report=>report.projects.filter(p=>p.group==='resources')
  if (!holdout && existsSync(join(folder,'score.json')))
    assert.deepEqual(resources(load('score')),resources(original))
  const results=[]
  for (const [i,source] of sources.entries()) {
    if (source.group!=='resources') continue
    const batch=receipt.projects[i], details=metadata.projects[i], scored=original.projects[i]
    const {repo,rev,lang}=source.project
    assert.deepEqual([scored.repo,scored.rev],[repo,rev])
    if (holdout) {
      // The two sealed votes determine labels and the declaration line.
      // Use the supplied run for the whole-entry baseline and all queries.
      checkBatch(batch,source.identity,source.sites)
      const votes=['A','B'].map(k=>manifestReader(data)('vote-'+k+'.json')[i])
      const {file,owner,member}=scored, line=votes[0].line
      const declarations=votes.every(v=>v.repo===repo && v.field===member && v.line===line) ?
        [{file,owner,member,line}]:[]
      source.locations={[member]:{declarations}}
      source.definitions={[member]:{storage:'memory'}}
      source.primary=source.sites.map((_,site)=>({site,resource:member}))
      const match=hit=>binding(hit.target,'memory',{declarations},details)==='target'
      for (const item of scored.items) {
        item.resource=member
        const row=batch.rows[item.site]
        item.complete=row.complete && !row.truncated
        const has=key=>row[key]?.some(hit=>hit.kind===item.metric && match(hit))
        item.result=has('confirmed')?'confirmed':has('possible')?'candidate':'absent'
      }
    }
    const dump=holdoutFacts ?? join(folder,'facts')
    const result=auditProject(source,batch,details,scored,
      ()=>read(join(dump,repo.replace('/','--')+'.json')),receipt)
    for (const r of result.rows) Object.assign(r,{batch:id,language:lang})
    results.push(result)
  }
  return {rows:results.flatMap(r=>r.rows),inputs:{predictions:digest(receipt),metadata:digest(metadata),
    facts:digest(results.map(({repo,factsDigest})=>[repo,factsDigest]))}}
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const string={type:'string'}
  const {values:{root,out,holdout,'holdout-facts':dump}}=parseArgs({options:{root:string,out:string,holdout:string,'holdout-facts':string}})
  assert(root || holdout || dump,'Pass --root <generalization run> or --holdout <prediction directory>')
  const report={version:1}
  if (root) {
    const runs=batches.map(b=>auditBatch(b,root))
    report.regression={inputs:Object.fromEntries(runs.map((r,i)=>[batches[i].id,r.inputs])),
      ...summarize(runs.flatMap(r=>r.rows))}
  }
  if (holdout || dump) {
    const data=join(evidence,'../release-holdout')
    const {rows,inputs}=auditBatch({id:'holdout',data},holdout ?? data,dump)
    report.holdout={inputs,...summarize(rows)}
  }
  if (out) writeFileSync(out,json(report),{flag:'wx'})
  else process.stdout.write(json(report))
}
