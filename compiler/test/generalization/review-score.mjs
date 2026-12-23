import assert from 'node:assert/strict'
import {digest,group,stable} from '../../core/util.mjs'
import {at,includes,outcome,same,target,uniqueRows} from './outcomes.mjs'

const roles = ['proposer','reviewer','draft']
const addresses = (row,role)=>[row?.[role]?.effect,row?.[role]?.kind].includes('call') ?
  row[role].targets : []
const judgment = answer=>[answer.effect,answer.complete,answer.targets.map(stable).sort()]

export function evaluationRows(analysis,inputs) {
  if (!analysis) return
  assert.equal(analysis.version,1)
  assert.match(analysis.protocolDigest,/^[0-9a-f]{64}$/)
  const seen = new Set()
  for (const [i,row] of analysis.rows.entries()) {
    assert.equal(row.index,i)
    const project = inputs.find(p=>p.identity.repo===row.repo)
    assert(project,row.repo)
    const {inputs:hash,group,rev} = project.identity
    assert.deepEqual([row.inputs,row.group,row.rev],[hash,group,rev])
    const key = stable([row.repo,row.id])
    assert(!seen.has(key),key)
    seen.add(key)
    assert.match(row.contextDigest,/^[0-9a-f]{64}$/)
    assert(row.sites.length && row.sites.every(j=>Number.isSafeInteger(j) && project.sites[j]))
    assert.equal(new Set(row.sites).size,row.sites.length)
    if (row.status!=='failed') assert(row.proposer && row.reviewer)
  }
  return group(analysis.rows,r=>r.repo)
}

export function compareAnalysis(data,projected,rows,answers,items,flags) {
  const {group,sites,primary,second} = data
  for (const row of answers) {
    const [site] = row.sites
    if (group!=='resources') for (const i of row.sites) assert(rows[i].issues.includes(row.id),row.id)
    if (row.status==='failed') continue
    if (group==='events' && primary[site].kind==='local' && second[site].kind==='local' &&
      same(primary[site].target,second[site].target)) {
      const t = primary[site].target
      for (const role of roles) {
        const predictions = addresses(row,role)
        items.push(outcome('reviewLocal.'+role,site,'yes',false,includes(predictions,t),{target:target(t)}))
        for (const address of predictions) if (!at(address,t)) flags.push({site,type:'otherReviewLocal',role,address})
      }
    }
    if (group==='routes') for (const role of roles) {
      const predictions = addresses(row,role)
      items.push(outcome('reviewExecution.'+role,site,'no',false,includes(predictions,primary[site].handler) ||
        includes(predictions,primary[site].entry)))
    }
    // A resource sample is a single expression inside an entry. The
    // reference is about the whole entry. Never transfer its full label.
    if (group!=='delegates') continue
    for (const role of roles) for (const address of addresses(row,role)) {
      if (!row.sites.some(i=>at(address,sites[i].candidate))) flags.push({site,type:'outsideReview',role,address})
    }
  }
  for (const {site,truth,dispatch,candidate} of projected ?? []) {
    const matches = answers.filter(row=>row.sites.some(i=>dispatch.includes(i)))
    for (const role of roles) {
      const predictions = uniqueRows(matches.flatMap(row=>addresses(row,role)))
      items.push(outcome('reviewTarget.'+role,site,truth,false,includes(predictions,candidate),
        {target:target(candidate),supplied:!!matches.length}))
    }
  }
}

export function reviewStats(analysis) {
  const projects = new Set(analysis.rows.map(r=>r.repo))
  const info = {projects:projects.size,contexts:analysis.rows.length,protocol:analysis.protocolDigest,
    digest:digest(analysis),live:!!analysis.live,statuses:{},matching:0,differing:0,bothUnknown:0,
    oneUnknown:0,completeDrafts:0,admitted:0}
  for (const {status,proposer,reviewer,draft} of analysis.rows) {
    info.statuses[status] = (info.statuses[status] ?? 0)+1
    if (status==='failed') continue
    if (proposer.effect==='unknown' && reviewer.effect==='unknown') info.bothUnknown++
    else if (proposer.effect==='unknown' || reviewer.effect==='unknown') info.oneUnknown++
    else if (stable(judgment(proposer))===stable(judgment(reviewer))) info.matching++
    else info.differing++
    if (draft?.complete) info.completeDrafts++
  }
  return info
}
