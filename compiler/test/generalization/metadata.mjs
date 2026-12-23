// Recover declaration descriptors and uncertainty bounds at the addresses
// in the receipt. Do not infer targets, add paths, or open any reference.
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {fileURLToPath} from 'node:url'
import {digest,json,strictJSON} from '../../core/util.mjs'
import {checkBatch,population} from './population.mjs'

const read = file=>strictJSON(readFileSync(file,'utf8'))
export function metadata(project,facts,rows) {
  const prefix = Object.keys(project.files).every(file=>file.startsWith('src/')) ? '' : 'src/'
  assert.deepEqual(Object.fromEntries(facts.files.map(f=>[f.file,f.hash])),
    Object.fromEntries(Object.entries(project.files).map(([f,h])=>[prefix+f,h])),project.repo)
  const symbols = new Map([...facts.symbols,...facts.resources].map(s=>[s.id,s]))
  const declarations = []
  for (const s of symbols.values()) {
    if (!s.slot && !s.location) continue
    const slot = s.slot ?? symbols.get(s.location.via)?.slot
    declarations.push({address:[s.file.slice(prefix.length),s.line,s.column,s.name],
      ...(slot && {slot}),...(s.location && {location:s.location.kind})})
  }
  const selected = new Set(rows.flatMap(r=>r.issues ?? []))
  const issues = {}
  for (const {id,subject,evidence,kind} of facts.uncertainties) {
    if (!selected.has(id)) continue
    assert(!issues[id],id)
    const flow = evidence.flow
    issues[id] = {kind,bound:subject.effectBound,subject:subject.kind,...(flow && {role:flow.role}),
      ...(flow?.truncated && {truncated:flow.previewOnly?'preview':'search'})}
  }
  assert.equal(Object.keys(issues).length,selected.size,project.repo)
  return {declarations,issues}
}

export function descriptors(receipt,dump,data,resourcesOnly=false) {
  const items = population(data,resourcesOnly)
  assert.equal(items.length,receipt.projects.length)
  const projects = items.map(({identity,project,sites},i)=>{
    const batch = receipt.projects[i]
    checkBatch(batch,identity,sites)
    const facts = read(join(dump,project.repo.replace('/','--')+'.json'))
    return {...identity,...metadata(project,facts,batch.rows)}
  })
  return {version:1,predictions:digest(receipt),projects}
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const string = {type:'string'}
  const {values:{predictions,dump,data,out,resourcesOnly}} = parseArgs({options:{
    predictions:string,dump:string,data:string,out:string,resourcesOnly:{type:'boolean'}}})
  assert(predictions && dump && out)
  writeFileSync(out,json(descriptors(read(predictions),dump,data,resourcesOnly)),{flag:'wx'})
}
