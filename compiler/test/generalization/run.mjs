// Rebuild the cross-project comparison without running any sampled project.
// The only network-enabled option fetches pinned Git blobs. No model is
// contacted and no declaration is published by this command.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync,mkdirSync,mkdtempSync,writeFileSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {parseArgs} from 'node:util'
import {json} from '../../core/util.mjs'
import {here} from './predict.mjs'
import {comparison,page} from './report.mjs'
import {evidence,read} from './score.mjs'
import {align,batches,compareArtifacts,fingerprint,names,regression,round} from './records.mjs'

// Keep the earlier regression receipts independently verifiable. A new
// release never rewrites the measurements a previous gate depended on.
const archive=join(evidence,'architecture-v1')

const string = {type:'string'}, flag = {type:'boolean'}
const rootKey = id=>id==='main'?'root':id+'-root'
const roots = Object.fromEntries(batches.map(({id})=>[rootKey(id),string]))
const {values:options} = parseArgs({options:{...roots,
  out:string,fetch:flag,check:flag,archive:flag,prepare:flag,pairs:string}})
assert(!options.archive || Object.keys(options).every(k=>['archive','out'].includes(k)),
  '--archive only reads the sealed artifacts. Pass only --out with it.')
assert(!options.prepare || !options.check && !options.pairs,'--prepare emits inputs only')
const output = resolve(options.out ?? 'output/generalization')
mkdirSync(options.out ? dirname(output) : output,{recursive:true})
const dir = options.out ? (mkdirSync(output),output) : mkdtempSync(join(output,'run-'))
console.log('Results',dir)
const save = (path,value)=>writeFileSync(path,typeof value==='string'?value:json(value),{flag:'wx'})
function run(script,...args) {
  execFileSync(process.execPath,[join(here,script+'.mjs'),...args],{stdio:'inherit'})
}
function checkSources(batch,root,inventory) {
  const args = ['--root',root]
  if (inventory) {
    args.push('--sites-only')
    if (options.fetch) args.push('--fetch')
  }
  if (batch.id==='main') {
    run('verify',...args)
    run('resources/verify',...args)
  } else {
    if (batch.inventory) run(batch.id+'/verify',...args)
    run('resources/verify','--out',batch.data,'--'+batch.id,...args)
  }
  if (!inventory) run('independent/verify','--out',batch.data,...args,
    ...(batch.resourcesOnly ? ['--resourcesOnly'] : []))
}
function stage(batch) {
  const {id,data,resourcesOnly} = batch
  const name = rootKey(id)
  const root = resolve(options[name] ?? join('output/unified',batch.root))
  checkSources(batch,root,true)
  const folder = join(dir,id)
  mkdirSync(folder)
  const dump = join(folder,'facts'), predictions = join(folder,'predictions.json')
  const cli = ['--root',root,'--data',data,...(resourcesOnly ? ['--resourcesOnly'] : [])]
  run('predict',...cli,'--deferred','--operations','--out',predictions,'--dump',dump)
  run('metadata',...cli,'--predictions',predictions,'--dump',dump,'--out',join(folder,'metadata.json'))
  const requests = join(folder,'requests.json')
  run('review',...cli,'--requests',join(folder,'contexts'),'--out',requests)
  return {batch,folder,cli,root,requests:read(requests)}
}
function opinions({folder,cli,batch,requests}) {
  const answers = join(folder,'answers.json')
  const paired = options.pairs && join(options.pairs,batch.id)
  if (paired && existsSync(paired)) {
    run('review',...cli,'--pair',paired,'--out',answers)
  } else {
    const stored = join(archive,batch.id,'answers.json')
    const prior = existsSync(stored) ? stored : join(evidence,batch.history,'answers.json')
    const aligned = align(requests,read(prior))
    if (aligned.missing.length) {
      save(join(folder,'needs-review.json'),{missing:aligned.missing})
      save(join(folder,'matched.json'),aligned.answers)
      console.warn(batch.id,'Missing independent judgments for indices',aligned.missing)
      return false
    }
    save(answers,aligned.answers)
  }
  run('review',...cli,'--answers',answers,'--out',join(folder,'analysis.json'))
  return true
}

let rounds
if (options.archive) {
  rounds = regression(archive)
} else {
  const staged = batches.map(stage)
  if (options.prepare) {
    console.log('No labels or judgments opened. Contexts are in each batch directory.')
    process.exit(0)
  }
  if (existsSync(archive)) regression(archive)
  const paired = staged.map(opinions)
  rounds = staged.map(({folder,batch,root},i)=>{
    checkSources(batch,root,false)
    const result = round(folder,batch,paired[i])
    save(join(folder,'score.json'),result.score)
    return result
  })
  if (paired.every(Boolean)) save(join(dir,'SHA256SUMS'),names.map(name=>fingerprint(join(dir,name))+'  '+name+'\n').join(''))
}
const data = comparison(...rounds.map(item=>[item]))
const summary = Object.fromEntries(batches.map(({id},i)=>{
  const {score:{summary,predictions,metadata,references}} = rounds[i]
  return [id,{predictions,metadata,references,...summary}]
}))
save(join(dir,'summary.json'),summary)
const report = join(dir,'report.html')
save(report,page(data))
console.log('Offline report',report)
if (options.check) {
  assert(existsSync(archive),'Missing regression archive')
  assert.deepEqual(compareArtifacts(dir,archive),[],'Regression artifacts changed. Inspect the fresh report and review changed contexts.')
  run('exclusions','--root',dir,'--out',join(dir,'exclusions.json'))
  assert.deepEqual(read(join(dir,'exclusions.json')),read(join(archive,'exclusions.json')),
    'Scoped query evidence changed. Inspect read and write exclusions separately from the unfiltered predictions.')
  console.log('Verified all prediction, metadata and paired review artifacts')
}
