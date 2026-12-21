// Compare two independently validated archives. Always compare case identities,
// never net scores. This module reads data only, even when CI tests a merge tree.
import {isDeepStrictEqual as same} from 'node:util'
import {compare} from '../snapshot.mjs'
import {attempts} from './database-observations.mjs'

function surface(manifest){
  const {adapters,...groups}=manifest.capabilities
  const members=[]
  for(const [kind,values] of Object.entries({...groups,databaseSuites:manifest.databaseSuites}))
    for(const value of values)members.push([kind,value])
  for(const [adapter,[languages,extensions]] of Object.entries(adapters)){
    members.push(['adapter',adapter])
    for(const language of languages)members.push(['language',adapter,language])
    for(const extension of extensions)members.push(['extension',adapter,extension])
  }
  return members.map(v=>JSON.stringify(v)).sort(compare)
}
const difference=(left,right)=>{
  const exclude=new Set(right)
  return left.filter(key=>!exclude.has(key))
}
const describe=({release,inputs,sha256,summary})=>({release,inputs:inputs.sha256,receipt:sha256,cases:summary.passed})
const rules=list=>list.map(v=>v.split('@')[0]).sort(compare)
const obligations=list=>list.map(v=>v.replace(/:\d+(?::\d+)?(?=#|$)/,'')).sort(compare)
const unsure=v=>v==='UNRESOLVED'||v==='UNCERTAIN'
const casesById=rows=>new Map(rows.map(row=>[row.id,row]))

// Anchors may move with the surrounding code. Relative operation positions,
// diagnostic marks and the link to the actual execution must survive.
function dbEvidence({observed:o,snippet:s}) {
  const {line,origin}=s
  const relative=n=>n-line
  const inside=origin && origin.file===s.file && origin.line>=line &&
    relative(origin.line)<s.code.split('\n').length
  return {
    sites:o.sites.map(([kind,op,n,column,prepared])=>[kind,op,relative(n),column,
      prepared==null?null:relative(prepared)]),
    marks:s.marks.map(([k,n,col])=>[k,relative(n),col]),
    origin:inside?[origin.file,relative(origin.line),origin.column]:origin?.file,
    detail:s.detail
  }
}

function dispatchEvidence({sites,gate,lookup,candidates}) {
  const row=s=>Number(s.split('@').at(-1).split(':')[0])
  const start=row(sites[0]??gate[0]??'@0:0')
  const at=s=>[s.split('@')[0],row(s)-start,s.split(':').at(-1)]
  return {sites:sites.map(at),gate:gate.map(at),lookup:lookup===undefined?undefined:lookup-start,candidates}
}

export function compareEvaluations(base,candidate) {
  const previous=base.verify(), current=candidate.verify()
  const before=casesById(previous.rows), after=casesById(current.rows)
  const left=[...before.keys()].sort(compare), right=[...after.keys()].sort(compare)
  const added=difference(right,left),removed=difference(left,right)
  const oldTools=surface(base.manifest),tools=surface(candidate.manifest)
  const capabilities={added:difference(tools,oldTools).map(k=>JSON.parse(k)),
    removed:difference(oldTools,tools).map(k=>JSON.parse(k))}
  const regressions=[],improvements=[],changed=[],cost=[]
  if(base.baselineHash!==candidate.baselineHash)
    regressions.push({id:'database-baseline',reason:'historical-cohort-replaced'})
  const shared={cases:0,writes:0,nonWrites:0,preciseBefore:0,preciseAfter:0,reviewBefore:0,reviewAfter:0}
  for(const id of left) {
    if(!after.has(id))continue
    const a=before.get(id),b=after.get(id),prior=a.observed,next=b.observed
    const fail=reason=>regressions.push({id,reason})
    const improve=reason=>improvements.push({id,reason})
    const review=reason=>changed.push({id,reason})
    if(id.startsWith('database/')){
      // A renamed probe, changed function body or different SQL experiment is
      // not a precision win over the original. Absolute lines may move.
      if(a.snippet.file!==b.snippet.file || a.snippet.code!==b.snippet.code)fail('source-replaced')
      else if(!same(a.runtime,b.runtime))fail('runtime-replaced')
      else {
        shared.cases++
        const write=attempts(a.runtime.operation)
        if(write) {
          shared.writes++
          if(prior.classification==='write')shared.preciseBefore++
          if(next.classification==='write')shared.preciseAfter++
        }else{
          shared.nonWrites++
          if(prior.classification==='review')shared.reviewBefore++
          if(next.classification==='review')shared.reviewAfter++
        }
        if(prior.classification!==next.classification) {
          if(next.classification==='review')fail(write?'write-lost':'new-false-block')
          else if(next.classification==='none'&&prior.classification==='read')fail('read-lost')
          else improve(write?'write-resolved':prior.classification==='review'?'false-block-cleared':'read-resolved')
        }else if(!same(a,b)){
          const old=dbEvidence(a),now=dbEvidence(b)
          if(!same(old.sites,now.sites)||!same(old.marks,now.marks))fail('database-site-changed')
          else if((old.origin!==undefined && !same(old.origin,now.origin)) ||
                  (old.detail!==undefined && old.detail!==now.detail))fail('database-proof-changed')
          else review('location-or-evidence')
        }
      }
      continue
    }
    if(id.startsWith('navigation/')&&prior.mcp) {
      const key=id.slice('navigation/'.length)
      const old=base.manifest.measurements[key],now=candidate.manifest.measurements[key]
      if(!now || !same({...old,routeFiles:null},{...now,routeFiles:null})) {
        fail('navigation-corpus-replaced')
        continue
      }
      const budget=base.manifest.budget[old.name]
      if(!(candidate.manifest.budget[old.name]>0 && candidate.manifest.budget[old.name]<=budget) || next.routeTokens>budget*prior.fullTokens)
        fail('navigation-budget-relaxed')
      if(next.routeFiles>prior.routeFiles)fail('extra-files')
      cost.push({id,routeFiles:next.routeFiles-prior.routeFiles,routeTokens:next.routeTokens-prior.routeTokens,
        compactFirst:next.mcp.compact.first-prior.mcp.compact.first,
        fullFirst:next.mcp.full.first-prior.mcp.full.first})
      continue
    }
    if(same(a,b))continue
    if(Object.hasOwn(base.manifest.languageProbes??{},id.split('/')[0])){
      if(prior.sourceSHA256!==next.sourceSHA256)fail('source-replaced')
      else if(!same(prior.runtime,next.runtime)||!same(prior.alternate,next.alternate))fail('runtime-replaced')
      else if(Object.keys(prior).some(key=>!same(prior[key],next[key])))fail('language-evidence-changed')
      else review('observation-added')
    }else if(id.startsWith('jvm/')){
      const was=rules(prior.gate),is=rules(next.gate)
      if(!same(prior.runtime,next.runtime)||!same(prior.alternate,next.alternate))fail('runtime-replaced')
      else if(!same(was.filter(k=>!unsure(k)),is.filter(k=>!unsure(k))) && !was.some(unsure))fail('confirmed-rule-changed')
      else if(!was.some(unsure)&&is.some(unsure))fail('new-uncertainty')
      else if(!was.some(unsure)&&!same(rules(prior.sites),rules(next.sites)))fail('confirmed-target-changed')
      else if(prior.alternate&&!same(prior.runtime,prior.alternate)&&was.some(unsure)&&!is.some(unsure))
        fail('open-dispatch-lost')
      else if(!same(was,is))fail('dispatch-obligations-changed')
      else if(!same(dispatchEvidence(prior),dispatchEvidence(next)))fail('dispatch-evidence-changed')
      else review('dispatch-evidence')
    }else if(prior.fail){
      if(!next.fail || prior.exit!==next.exit)fail('verdict-changed')
      else if(prior.reason!==next.reason)fail('verification-reason-changed')
      else if(prior.signature!==next.signature)fail('pinned-signature-changed')
      else if(!same(prior.quantities,next.quantities)||!same(prior.failed,next.failed))fail('behavior-changed')
      else if(!same(obligations(prior.fail),obligations(next.fail)))fail('confirmed-rule-changed')
      else if(!same(prior.builds,next.builds))fail('builds-changed')
      else if(a.adapters&&difference(a.adapters,b.adapters??[]).length)fail('project-adapter-lost')
      else if(prior.kind==='typed'&&next.kind!=='typed')fail('typed-signature-lost')
      else if(!same(prior.pr,next.pr)||!same(prior.files,next.files)||prior.review!==next.review||
          !same(obligations(prior.proposal??[]),obligations(next.proposal??[])))fail('pr-obligations-changed')
      else if(!same(obligations(prior.unknown),obligations(next.unknown)))fail('unknown-obligations-changed')
      else review('gate-evidence')
    }else if(id.startsWith('navigation/')&&id!=='navigation/compact-route'){
      // A different assertion under the same name must not erase a previously
      // measured behavior. Additional fields are welcome.
      if(Object.keys(prior).some(key=>!same(prior[key],next[key])))fail('navigation-witness-changed')
      else review('observation-added')
    }else if(id.startsWith('project/')&&id.endsWith('/navigate')){
      if(prior.query!==next.query || !same(obligations([prior.entry,prior.write]),obligations([next.entry,next.write])))
        fail('navigation-target-changed')
      else review('gate-evidence')
    }else review('observation-changed')
  }
  const blocked=!!(removed.length||capabilities.removed.length||regressions.length)
  return {schema:1,base:describe(previous),candidate:describe(current),blocked,
    common:left.length-removed.length,added,removed,capabilities,regressions,improvements,changed,
    database:shared,navigationCostDelta:cost}
}
