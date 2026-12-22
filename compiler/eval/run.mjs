import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { root, audit, fingerprint, capabilities, gitReport } from './audit.mjs'
import { compare, observations } from './compare.mjs'
import { dashboard } from './dashboard.mjs'
import { ensure, json, stable, strictJSON } from '../core/util.mjs'

const manifestFile = path.join(root, 'compiler/eval/manifest.json')
const archive = path.join(root, 'docs/gate/evidence/eval-v3.json')
const candidate = phase => path.join(root, 'output/eval-v3'+(phase===5?'':'-phase'+phase)+'.json')
const read = file => strictJSON(fs.readFileSync(file,'utf8'),file)
const page = file => file.replace(/\.json$/,'.html')
export const manifest = read(manifestFile)

export async function collect(phase) {
  ensure(manifest.schema===3 && Number.isInteger(phase) && phase>=0 && phase<=5,
    'INVALID_EVAL','Expected schema 3 and phase 0..5')
  const work = []
  for (const suite of manifest.suites) {
    ensure(/^[a-z][a-z0-9-]*$/.test(suite.name) && Number.isInteger(suite.phase) &&
      suite.phase>=0 && suite.phase<=5 && suite.cases.length,'INVALID_EVAL','Invalid suite')
    if (suite.phase>phase) continue
    const { cases } = await import('./suites/' + suite.name + '.mjs')
    const missing = suite.cases.filter(id => !Object.hasOwn(cases,id) || typeof cases[id]!=='function')
    const extra = Object.keys(cases).filter(id => !suite.cases.includes(id))
    ensure(!missing.length && !extra.length && new Set(suite.cases).size===suite.cases.length,
      'case-removed', suite.name+' manifest mismatch '+JSON.stringify({missing,extra}))
    for (const id of suite.cases) work.push({id:suite.name+'/'+id,suite:suite.name,phase:suite.phase,run:cases[id],
      ...(['static-precision','polyglot'].includes(suite.name) && manifest.projects[id] && {expected:manifest.projects[id]})})
  }
  ensure(work.length && new Set(work.map(w=>w.id)).size===work.length,'INVALID_EVAL','Duplicate or empty cases')
  return work
}
export async function evaluate(phase,{verbose=true}={}) {
  const inputs = fingerprint()
  const available = capabilities(manifest)
  const cases = []
  for (const {run,...spec} of await collect(phase)) {
    try {
      const result = await run()
      cases.push({...result,...spec,ok:true})
      if (verbose) console.error('✓',spec.id)
    } catch (error) {
      cases.push({...spec,ok:false,code:error.code ?? 'case-failed',message:error.message})
      if (verbose) console.error('✗',spec.id,error.stack)
    }
  }
  ensure(inputs===fingerprint(),'INPUT_DRIFT','Evaluation inputs changed during the run')
  return {schema:3,phase,inputs,capabilities:available,cases}
}

function save(file, result) {
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,json(result))
  fs.writeFileSync(page(file),dashboard(result))
}
function finish(summary, errors) {
  console.log(json({...summary,errors}))
  if (errors.length) process.exitCode = 1
}

async function main() {
  const modes = ['check','diff','sync','record','audit']
  const { values:opts } = parseArgs({options:{
    ...Object.fromEntries(['phase','base','candidate','out'].map(k=>[k,{type:'string'}])),
    ...Object.fromEntries([...modes,'enforce-budgets'].map(k=>[k,{type:'boolean'}]))
  }})
  ensure(modes.filter(k=>opts[k]).length<=1,'INVALID_EVAL','Use one evaluation mode')
  const phase = Number(opts.phase ?? 5)
  const flags = {enforceBudgets:opts['enforce-budgets'],phase:opts.phase===undefined?undefined:phase}
  if (opts.diff) {
    const report = value => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) ? gitReport(value) : read(value)
    const base = report(opts.base ?? archive), next = report(opts.candidate ?? candidate(phase))
    const errors = compare(base,next,flags)
    const invalid = errors.some(e=>e.code==='invalid-evidence')
    return finish(invalid?{}:{inputsChanged:base.inputs!==next.inputs,
      common:base.cases.filter(b=>next.cases.some(c=>c.id===b.id)).length,
      removed:base.cases.filter(b=>!next.cases.some(c=>c.id===b.id)).map(c=>c.id),
      added:next.cases.filter(c=>!base.cases.some(b=>b.id===c.id)).map(c=>c.id),observations:observations(next)},errors)
  }
  if (opts.sync || opts.audit) {
    audit()
    const ids = (await collect(phase)).map(c=>c.id)
    const found = capabilities(manifest), inputs = fingerprint()
    if (opts.sync) return finish({schema:3,phase,inputs,capabilities:found,cases:ids},[])
    const file = opts.base ?? archive
    const report = read(file)
    const errors = compare(report,report,flags.enforceBudgets?{enforceBudgets:true}:{})
    if (report.inputs!==inputs || report.phase<phase ||
        stable(found)!==stable(report.capabilities) ||
        stable(ids)!==stable(report.cases.filter(c=>c.phase<=phase).map(c=>c.id))) errors.push({code:'stale-evidence'})
    if (fs.readFileSync(page(file),'utf8')!==dashboard(report)) errors.push({code:'dashboard-drift'})
    return finish({schema:3,phase,inputs,cases:ids.length,file},errors)
  }
  const file = path.resolve(opts.out ?? candidate(phase))
  ensure(file.endsWith('.json') && file!==archive,'INVALID_EVAL','Choose a candidate .json path separate from the archive')
  if (opts.record) ensure(!process.env.CI && phase===5,'INVALID_RECORD','Only a complete local run may be recorded')
  const result = await evaluate(phase)
  save(file,result)
  const base = opts.check ? read(opts.base ?? archive) : result
  const errors = compare(base,result,flags)
  if (opts.check && result.inputs!==base.inputs) errors.push({code:'stale-evidence'})
  if (opts.record && !errors.length) save(archive,result)
  finish({phase,cases:result.cases.length,file,dashboard:page(file),observations:observations(result),
    ...(opts.record && !errors.length && {recorded:archive})},errors)
}
if (import.meta.main) main().catch(e=>{ console.error(e); process.exitCode=2 })
