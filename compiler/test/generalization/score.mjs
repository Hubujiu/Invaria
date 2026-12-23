import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {digest,group,hash,json,strictJSON} from '../../core/util.mjs'
import {here} from './predict.mjs'
import {checkBatch} from './population.mjs'
import {references} from './independent/verify.mjs'
import {evaluateDelegates,evaluateDispatch} from './dispatch-score.mjs'
import {evaluateStorage} from './storage-score.mjs'
import {compareAnalysis,evaluationRows,reviewStats} from './review-score.mjs'
import {counts} from './outcomes.mjs'

export const evidence = resolve(here,'../../../docs/gate/evidence/generalization')
export const read = file=>strictJSON(readFileSync(file,'utf8'))
const flags = entries=>Object.fromEntries([...group(entries,x=>x.type)].map(([type,list])=>[type,list.length]))
const tally = projects=>({sites:projects.reduce((n,p)=>n+p.sites,0),
  errors:projects.reduce((n,p)=>n+p.errors.length,0),
  metrics:counts(projects.flatMap(p=>p.items)),flags:flags(projects.flatMap(p=>p.flags))})
const breakdown = (projects,by)=>Object.fromEntries([...group(projects,by)].map(([name,list])=>[name,tally(list)]))

export function verifySums(folder,names) {
  const lines = names.map(name=>hash(readFileSync(join(folder,name)))+'  '+name+'\n')
  assert.equal(readFileSync(join(folder,'SHA256SUMS'),'utf8'),lines.join(''),folder)
  return lines
}

const resourceLabels = ['projects','sites','scope','resources-reference'].map(n=>n+'.json')

export function score(receipt,metadata,analysis,data=here,resourcesOnly=false,receipts) {
  const population = references(data,resourcesOnly)
  assert.equal(receipt.version,3)
  assert(receipt.deferred===undefined || receipt.deferred===true)
  assert(receipt.operations===undefined || receipt.operations===true)
  assert.equal(metadata.version,1)
  assert.equal(receipt.projects.length,population.length)
  assert.equal(metadata.projects.length,population.length)
  assert.equal(metadata.predictions,digest(receipt),'Metadata belongs to a different prediction batch')
  const answers = evaluationRows(analysis,population,receipts)
  const projects = population.map((source,i)=>{
    const {identity,sites} = source, batch = receipt.projects[i], info = metadata.projects[i]
    checkBatch(batch,identity,sites)
    const {declarations,issues,...input} = info
    assert.deepEqual(input,identity)
    const {rows,errors} = batch
    const required = new Set(rows.flatMap(row=>row.issues ?? []))
    assert.deepEqual(new Set(Object.keys(issues)),required,identity.repo)
    assert(Array.isArray(declarations))
    const items = [], flags = []
    let projected
    if (identity.group==='resources') {
      for (const row of rows) if (row.declaration) {
        assert.equal('deferred' in row,!!receipt.deferred,identity.repo+' mixed consumption measurements')
        assert.equal('operations' in row,!!receipt.operations,identity.repo+' mixed operation measurements')
      }
      evaluateStorage(source,rows,info,items,flags,receipt.deferred,receipt.operations)
    }
    else if (identity.group==='delegates') projected = evaluateDelegates(source,rows,info,items,flags)
    else evaluateDispatch(source,rows,info,items,flags)
    if (answers) compareAnalysis(source,projected,rows,answers.get(identity.repo) ?? [],items,flags)
    return {...identity,sites:sites.length,items,flags,errors}
  })
  const summary = {
    projects:projects.length,
    byGroup:breakdown(projects,p=>p.group),byCohort:breakdown(projects,p=>p.cohort),
    byLanguage:breakdown(projects,p=>p.group+'/'+p.lang),byRepo:breakdown(projects,p=>p.repo),
    ...(analysis && {review:reviewStats(analysis)})
  }
  return {version:1,predictions:digest(receipt),metadata:digest(metadata),
    references:digest(population),summary,projects}
}

// Verify the pre-reveal receipt, including the pairing between requests and
// the read-only analysis. Descriptors have their own post-freeze checksums.
export function frozen(folder=evidence) {
  verifySums(here,['projects','sites','route-projects','route-sites','delegate-projects','delegate-sites',
    'events-reference','routes-reference','delegates-reference'].map(n=>n+'.json'))
  verifySums(join(here,'resources'),resourceLabels)
  verifySums(join(here,'independent'),['delegates','events','locations','resources','routes'].map(n=>n+'.json'))
  const load = file=>read(join(folder,file))
  const extra = readFileSync(join(folder,'supplement.sha256'),'utf8').trim().split('\n')
  const descriptors = ['first/receipt.json','baseline-metadata.json','first/metadata.json']
  assert.deepEqual(extra,descriptors.map(name=>hash(readFileSync(join(folder,name)))+'  '+name))
  const receipt = load('first/receipt.json')
  const files = ['baseline.json','first/predictions.json','first/requests.json','first/answers.json','first/analysis.json']
  assert.deepEqual(Object.keys(receipt.artifacts).sort(),files.sort())
  for (const file of files) assert.equal(hash(readFileSync(join(folder,file))),receipt.artifacts[file],file)
  const requests = load('first/requests.json'), answers = load('first/answers.json'), analysis = load('first/analysis.json')
  assert.equal(analysis.answersSha256,receipt.artifacts['first/answers.json'])
  for (const artifact of [answers,analysis]) {
    assert.equal(artifact.protocolDigest,requests.protocolDigest)
    assert.deepEqual(artifact.rows.map(({proposer,reviewer,draft,status,...input})=>input),requests.rows)
  }
  return {base:score(load('baseline.json'),load('baseline-metadata.json')),
    first:score(load('first/predictions.json'),load('first/metadata.json'),analysis,here,false,{requests,answers})}
}

export function frozenSecond(folder=join(evidence,'unseen'),data=join(here,'unseen')) {
  return frozenResources(folder,data,resourceLabels)
}

export function frozenThird(folder=join(evidence,'third'),data=join(here,'third')) {
  return frozenResources(folder,data,['projects.json','sites.json','scope.json','plan.json','origins.json',
    'resources-reference.json'],'unseen')
}

export function frozenFourth(folder=join(evidence,'fourth'),data=join(here,'fourth')) {
  verifySums(join(data,'audit'),['locations.json'])
  return frozenResources(folder,data,['plan.json','projects.json','origins.json','sites.json','scope.json',
    'resources-reference.json'],'third')
}

function frozenResources(folder,data,files,previous) {
  const load = file=>read(join(folder,file))
  verifySums(folder,['freeze.json','answers.json','analysis.json'])
  const receipt = load('freeze.json')
  const {artifacts,comparison} = receipt
  const labels = verifySums(data,files)
  verifySums(join(data,'independent'),['resources.json','locations.json'])
  // Every blind engine received exactly these two manifests, independently
  // of the original order of the broader source inventory.
  const inputs = ['projects.json','sites.json'].map(name=>labels[files.indexOf(name)])
  assert.equal(hash(inputs.join('')),receipt.inputSha256)
  assert.equal(hash(readFileSync(join(data,'scope.json'))),receipt.scopeSha256)
  if (previous) {
    assert.equal(hash(labels.slice(0,-1).join('')),receipt.inventorySha256)
    assert.equal(receipt.base,read(join(evidence,previous,'freeze.json')).revision)
    assert.equal(comparison,undefined)
  } else {
    assert.equal(comparison.changedFile,'compiler/core/snapshot.mjs')
    assert.equal(comparison.source,receipt.revision)
    assert.notEqual(comparison.original,comparison.replacement)
    assert.equal(comparison.unchangedProjectsByteIdentical,comparison.originalProjectsRead)
  }
  assert.deepEqual(Object.keys(artifacts).sort(),['predictions.json','metadata.json','baseline.json',
    'baseline-metadata.json','requests.json'].sort())
  for (const [file,sha] of Object.entries(artifacts)) assert.equal(hash(readFileSync(join(folder,file))),sha,file)
  const requests = load('requests.json'), answers = load('answers.json'), analysis = load('analysis.json')
  assert.equal(analysis.answersSha256,hash(readFileSync(join(folder,'answers.json'))))
  assert.equal(analysis.audit?.dryRun,true)
  const base = score(load('baseline.json'),load('baseline-metadata.json'),undefined,data,true)
  const first = score(load('predictions.json'),load('metadata.json'),analysis,data,true,{requests,answers})
  const {resources} = first.summary.byGroup
  assert.equal(first.summary.projects,receipt.projects)
  assert.equal(first.summary.review.contexts,receipt.contexts)
  assert.equal(resources.sites,receipt.entries)
  for (const kind of ['read','write']) assert.equal(resources.metrics[kind].total,receipt.pairs)
  return {base,first}
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const string = {type:'string'}
  const {values:{predictions,metadata,analysis,out,data,resourcesOnly,requests,answers}} =
    parseArgs({options:{predictions:string,metadata:string,analysis:string,out:string,data:string,requests:string,
      answers:string,resourcesOnly:{type:'boolean'}}})
  assert(predictions && metadata && out)
  const review = analysis && read(analysis)
  const receipts = review && {requests:read(requests ?? join(dirname(analysis),'requests.json')),
    ...(!review.live && {answers:read(answers ?? join(dirname(analysis),'answers.json'))})}
  const result = score(read(predictions),read(metadata),review,data,resourcesOnly,receipts)
  writeFileSync(out,json(result),{flag:'wx'})
  console.log(result.summary.projects+' projects, '+result.projects.reduce((n,p)=>n+p.sites,0)+' sites scored')
}
