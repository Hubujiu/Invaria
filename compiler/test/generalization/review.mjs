// Collect both readers' inputs from a fresh, unapproved generation. The
// annotation files and prior proposals are neither required nor consulted.
import assert from 'node:assert/strict'
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {analysisProtocol,validateAnswer} from '../../ai/analysts.mjs'
import {compare,digest,hash,json,strictJSON} from '../../core/util.mjs'
import {replay} from '../write-evaluation.mjs'
import {eachProject,same} from './predict.mjs'

const roles = ['proposer','reviewer']
const protocol = roles.map(analysisProtocol)
const protocolDigest = digest(protocol)
const string = {type:'string'}
const {values} = parseArgs({options:{root:string,data:string,out:string,requests:string,engine:string,
  answers:string,pair:string,live:{type:'boolean'},resourcesOnly:{type:'boolean'}}})
const {root,out,requests,answers,pair,live} = values
assert(root && out && [requests,answers,pair,live].filter(Boolean).length===1,
  'Pass --root <Git directories> --out <new receipt.json> and one of --requests <new private directory>, --pair <answer directory>, --answers <frozen.json>, --live')
const save = (file,data)=>writeFileSync(file,json(data),{flag:'wx'})
const load = file=>strictJSON(readFileSync(file,'utf8'))
const frozen = answers && load(answers)
if (frozen) {
  assert.equal(frozen.version,1)
  assert.equal(frozen.protocolDigest,protocolDigest)
}
if (requests) {
  mkdirSync(requests)
  for (const role of roles) {
    mkdirSync(join(requests,role))
    save(join(requests,role,'protocol.json'),analysisProtocol(role))
  }
}
const receipt = {version:1,protocolDigest,rows:[]}
// Archived v1 pairs predate the explicit counters. Preserve their bytes
// while enforcing the same read-only checks on every replay.
if (!frozen || frozen.dryRun) receipt.dryRun = true
if (live || frozen?.dryRun) receipt.audit = {dryRun:true,reviewed:0,pending:0,admitted:0}
const stamp = n=>String(n).padStart(3,'0')+'.json'

// All unique delegated invocations. For a different check on possible
// over-attribution, use one registration and one event call per project.
// The resource group samples at most one open read and one open write.
// Rank by a source-derived digest, before consulting any annotations.
function select({group,repo,rev,facts,prefix,sites}) {
  const issues = facts.uncertainties.filter(u=>['call','access','resource'].includes(u.subject.kind) &&
    u.subject.effectBound!=='may-escape' && u.kind!=='conditional-inactive')
  const found = new Map()
  for (const [i,site] of sites.entries()) {
    const point = {...site,file:prefix+site.file}
    const options = group==='resources' ?
      issues.filter(u=>u.site.file===point.file && u.site.line>=point.line && u.site.line<=point.end &&
        u.evidence.flow?.role==='receiver' && ['may-read','may-write'].includes(u.subject.effectBound)) :
      issues.filter(u=>same(point,u.site) && u.subject.kind==='call')
    for (const u of options) {
      if (!found.has(u.id)) found.set(u.id,{id:u.id,sites:[],bound:u.subject.effectBound,rank:digest([repo,rev,u.site])})
      found.get(u.id).sites.push(i)
    }
  }
  const rows = [...found.values()].sort((a,b)=>compare(a.rank,b.rank) || compare(a.id,b.id))
  if (group==='delegates') return rows
  if (group==='resources') return ['may-read','may-write'].map(b=>rows.find(r=>r.bound===b)).filter(Boolean)
  return rows.slice(0,1)
}

await eachProject(values,async project=>{
  const {group,repo,rev,ask,facts,inputs} = project
  const positions = select(project)
  const ids = positions.map(p=>p.id)
  if (!ids.length) return
  const {items} = await ask('bindings context',{ids,limit:32})
  assert.equal(items.length,ids.length)
  const rows = []
  for (const {id,sites,bound} of positions) {
    const job = items.find(i=>i.context?.issue.id===id)
    assert(job && !job.error,repo+' '+id)
    const {context} = job
    const index = receipt.rows.length
    const row = {index,group,repo,rev,inputs,id,sites,bound,contextDigest:digest(context)}
    if (requests) {
      assert(!context.issue.resolution)
      for (const role of roles) save(join(requests,role,stamp(index)),context)
    } else if (pair) {
      for (const role of roles) {
        const record = load(join(pair,role,stamp(index)))
        assert.equal(record.id,id)
        assert.equal(record.contextDigest,row.contextDigest)
        row[role] = validateAnswer(record.answer,context)
      }
    } else if (frozen) {
      const {proposer,reviewer,...input} = frozen.rows[index]
      assert.deepEqual(input,row,'Frozen review input differs for '+repo+' '+id)
      rows.push({...row,proposer,reviewer})
    }
    receipt.rows.push(row)
  }
  if (requests || pair) return
  const playback = frozen && replay(rows,ids,'cross-project')
  const generated = await ask('bindings generate',{ids,limit:32,dryRun:true},playback ? {analysts:playback.analysts} : {})
  playback?.verify()
  assert.equal(generated.written,false)
  assert.equal(generated.items.length,ids.length)
  const current = await ask('facts')
  assert.equal(digest(current.facts),digest(facts),'Dry-run changed L2')
  const {model} = await ask('model')
  const pending = model.uncertainties.filter(u=>ids.includes(u.id) && u.status==='pending')
  const admitted = [...model.calls,...model.accesses].filter(e=>e.uncertaintyId)
  assert.deepEqual(pending.map(u=>u.id).sort(),[...ids].sort())
  assert.equal(admitted.length,0)
  if (receipt.audit) {
    receipt.audit.reviewed += generated.items.length
    receipt.audit.pending += pending.length
    receipt.audit.admitted += admitted.length
  }
  const symbols = new Map([...facts.symbols,...facts.resources].map(s=>[s.id,s]))
  const address = id=>{
    const s = symbols.get(id)
    assert(s,id)
    return [s.file.slice(project.prefix.length),s.line,s.column,s.name]
  }
  for (const result of generated.items) {
    const row = receipt.rows.find(r=>r.repo===repo && r.id===result.id)
    if (result.status==='failed') {
      assert(live,repo+' '+result.id+' '+result.reason)
      row.error = result.reason
    } else {
      for (const [role,key] of [['proposer','proposal'],['reviewer','review']]) {
        const {effect,targets,complete} = result[key]
        row[role] = {effect,targets:targets.map(address),complete}
      }
    }
    row.status = result.status
    if (result.rule) {
      row.draft = {kind:result.rule.kind,targets:result.rule.targets.map(address),complete:result.rule.complete}
      const u = facts.uncertainties.find(u=>u.id===result.id)
      if (u.evidence.flow) assert.equal(result.rule.complete,false)
    }
  }
})
if (requests) {
  const index = receipt.rows.map(({index,id,contextDigest})=>({index,id,contextDigest}))
  for (const role of roles) save(join(requests,role,'checksums.json'),index)
}
if (frozen) {
  assert.equal(receipt.rows.length,frozen.rows.length)
  receipt.answersSha256 = hash(readFileSync(answers))
}
if (live) receipt.live = true
save(out,receipt)
console.log(receipt.rows.length,'requests per role',Object.fromEntries(
  [...Map.groupBy(receipt.rows,r=>r.status ?? r.group)].map(([k,rs])=>[k,rs.length])))
console.log(hash(readFileSync(out)),out)
