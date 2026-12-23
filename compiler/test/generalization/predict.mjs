// Run before opening the independent annotations. The prediction pass reads
// only immutable source blobs, their checksums and the unlabeled site lists.
import assert from 'node:assert/strict'
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import {fixture} from '../helpers.mjs'
import {digest,group,hash,json,unique} from '../../core/util.mjs'
import {effectKernel} from '../../model/effects.mjs'
import {effects,graph} from '../../model/navigation.mjs'
import {manifestReader,sources} from './sources.mjs'

export const cohorts = [['events',''],['routes','route-'],['delegates','delegate-'],['resources','resources/']]
export const frames = resourcesOnly=>resourcesOnly ? [['resources','']] : cohorts
export const here = dirname(fileURLToPath(import.meta.url))
export const same = (site,s)=>s.file===site.file && s.line===site.line && s.column===site.column && (s.end ?? s.line)===site.end
const inside = (site,s)=>s.file===site.file && (s.line>site.line || s.line===site.line && s.column>site.column)
  && (s.line<site.end || s.line===site.end && s.column<site.endColumn)
const sort = values=>unique(values.filter(Boolean))

// Use exact source positions, never bare names. Return all predicted targets,
// including targets absent from the sample. A callback supplied to an API
// and an invocation on the API are separate predictions.
export function predictions(facts,sites,prefix,projection,snapshot,{deferred=false,operations=false}={}) {
  // Older facts record the same missing key in the linker's summary. Apply
  // this adapter to both inputs so that a file-wide search hint never scores
  // as an executable target on either side.
  function normalize(u) {
    const key = /^Missing (source:.+)$/.exec(u.reason.summary)?.[1]
    if (!key || u.evidence.missingLinkKey) return u
    return {...u,evidence:{...u.evidence,missingLinkKey:key}}
  }
  projection = {...projection,uncertainties:projection.uncertainties.map(normalize)}
  const byId = new Map(projection.uncertainties.map(u=>[u.id,u]))
  const issuesAt = facts.uncertainties.map(u=>byId.get(u.id) ?? normalize(u))
  const symbols = new Map([...facts.symbols,...facts.resources].map(s=>[s.id,s]))
  const fn = id=>symbols.get(id)?.kind==='function'
  const address = id=>{
    const s = symbols.get(id)
    if (!s) return id
    return [s.file.slice(prefix.length),s.line,s.column,s.name]
  }
  const locate = site=>({...site,file:prefix+site.file})
  // Run a common read-only traversal on both snapshots. Do not assume
  // that the older executable itself had an effects command.
  const cache = new Map()
  function reach(start,resource=false) {
    if (cache.has(start)) return cache.get(start)
    const data = {}
    for (const view of ['confirmed','possible']) {
      const result = effects(projection,{start,view,limit:Infinity})
      data[view] = result.items.map(({kind,binding,path})=>({kind,target:address(binding),
        path:path.map(s=>[s.file.slice(prefix.length),s.line,s.column,s.kind,s.provenance])}))
      if (result.truncated || result.possibleTruncated) data.truncated = true
      data.complete = result.staticComplete
      data.frontiers = result.counts.frontiers
    }
    // Keep the original buckets independent of the additional consumption
    // scenario. Its conditional step must never look like a direct call.
    if (deferred && resource) {
      const result = effects(projection,{start,view:'deferred',limit:Infinity})
      data.deferred = result.items.map(({kind,binding,path,consumption})=>({kind,target:address(binding),consumption,
        path:path.map(s=>[s.file.slice(prefix.length),s.line,s.column,s.kind,s.provenance])}))
      data.unmatchedReturns = result.counts.unmatchedReturns
      data.deferredTruncated = result.deferredTruncated
    }
    // Preserve the original resource query verbatim. Enumerate distinct
    // terminal operations without consulting any reference locations.
    if (operations && resource) {
      data.operations = {}
      for (const view of deferred ? ['confirmed','possible','deferred'] : ['confirmed','possible']) {
        const result = effects(projection,{start,view,groupBy:'operation',limit:Infinity})
        data.operations[view] = result.items.map(({kind,binding,path,consumption})=>{
          const {argumentSite,uncertaintyId,end} = path.at(-1)
          return {kind,target:address(binding),...(consumption && {consumption}),
            ...(argumentSite && {argument:[argumentSite.line,argumentSite.column]}),...(end && {end}),
            ...(uncertaintyId && {uncertaintyId}),
            path:path.map(s=>[s.file.slice(prefix.length),s.line,s.column,s.kind,s.provenance])}
        })
      }
    }
    cache.set(start,data)
    return data
  }
  const rows = sites.map((raw,site)=>{
    const point = locate(raw)
    if (raw.role) {
      const match = facts.symbols.filter(s=>fn(s.id) && s.file===point.file && s.line===point.line &&
        s.column===point.column && s.end===point.end)
      if (match.length!==1) return {site,unmatched:match.length}
      return {site,declaration:address(match[0].id),...reach(match[0].id,true)}
    }
    const collision = sites.some(s=>same(s,raw) && s.endColumn!==raw.endColumn)
    const fragment = site=>{
      const lines = snapshot[prefix+site.file].split(/\r\n?|\n/).slice(site.line-1,site.end)
      lines[lines.length-1] = lines.at(-1).slice(0,site.endColumn-1)
      lines[0] = lines[0].slice(site.column-1)
      return lines.join('\n')
    }
    // A line number and start column cannot disambiguate f()(). Require an
    // exact expression on a colliding site. Count all sites in the census.
    const matches = (s,expression)=>same(point,s) && (!collision ||
      (s.endColumn!==undefined ? s.endColumn===raw.endColumn : expression===fragment(raw)))
    const issues = issuesAt.filter(u=>matches(u.site,u.reason.expression))
    const flow = issues.flatMap(u=>u.evidence.flow?.role==='invoke' ? [u.evidence.flow] : [])
    const calls = facts.calls.filter(c=>matches(c))
    const writes = facts.accesses.filter(a=>matches(a) && a.kind==='write')
    const inputs = (facts.functionInputs ?? []).filter(c=>matches(c))
    // Score the production query's open edges, including its exclusions for
    // references, inactive operations and deferred function values.
    const alternatives = issues.flatMap(u=>[...effectKernel.alternatives(projection,{symbols},u)])
    const candidates = sort(alternatives.filter(e=>e.kind==='call').map(e=>e.to))
    const result = {site,calls:sort(calls.map(c=>c.to)).map(address),candidates:candidates.map(address),
      writes:sort(writes.map(a=>a.binding)).map(address),issues:issues.map(u=>u.id)}
    if (!raw.via && !raw.callback) {
      if (collision) {
        result.collision = true
        const edges = [...facts.calls,...facts.accesses].filter(c=>same(point,c) && !matches(c))
        if (edges.length) result.unattributed = edges.map(c=>[c.kind ?? 'call',address(c.to ?? c.binding)])
      }
      const actual = sort(calls.map(c=>c.to))
      const possible = alternatives.filter(e=>e.kind==='write').map(e=>e.to)
      for (const id of sort([...actual,...candidates])) {
        const edges = alternatives.filter(e=>e.kind==='call' && e.to===id)
        if (!actual.includes(id) && edges.length && edges.every(e=>e.dispatchRanges)) {
          // Starting at the receiver would incorrectly include its reset
          // and close handlers. Run the same traversal with this ingress.
          const g = graph(projection)
          g.byCaller ??= group(projection.uncertainties,u=>u.enclosing)
          const selected = new Set()
          for (const edge of edges) {
            const {hits} = effectKernel.walk(projection,g,[id],64,'possible',edge)
            for (const hit of hits.values()) if (hit.edge.kind==='write') selected.add(hit.edge.to)
          }
          if (selected.size) (result.possibleIndirectWrites ??= []).push(...[...selected].map(address))
          continue
        }
        const {confirmed,possible:assumed} = reach(id)
        for (const hit of [...confirmed,...assumed]) if (hit.kind==='write') {
          const bucket = actual.includes(id) && confirmed.includes(hit) ? 'indirectWrites':'possibleIndirectWrites'
          result[bucket] ??= []
          result[bucket].push(hit.target)
        }
      }
      if (possible.length) result.possibleWrites = sort(possible).map(address)
    }
    if (raw.via) {
      const via = locate(raw.via)
      const overlap = sites.some(s=>s.via && same(s.via,raw.via) && s.via.endColumn!==via.endColumn)
      function carried(s) {
        const decl = symbols.get(s.to), carrier = raw.carrier
        return s.kind==='argument' && s.index===raw.slot && same(via,s) &&
          (s.endColumn===undefined ? !overlap : s.endColumn===via.endColumn) &&
          decl?.file===prefix+carrier.file && decl.line===carrier.line &&
          (carrier.column===undefined || decl.column===carrier.column) &&
          (carrier.end===undefined || decl.end===carrier.end)
      }
      // A path-level hit requires that the actual transfer to this parameter
      // carries this declaration at the given call site. A coincident target
      // from a different caller can only contribute to the projected score.
      result.passed = sort(flow.flatMap(f=>f.steps
        .filter(s=>carried(s) && f.targets.includes(s.source) && candidates.includes(s.source))
        .map(s=>s.source))).map(address)
    }
    if (raw.callback) {
      const handlers = sort(inputs.filter(i=>i.kind==='decorate' || i.index===1).map(i=>i.target))
      result.inputs = handlers.map(address)
      result.referencesInside = sort(facts.references.filter(c=>inside(point,c) && fn(c.to)).map(c=>c.to)).map(address)
      result.effects = handlers.map(id=>({input:address(id),...reach(id)}))
      result.invoked = calls.some(c=>handlers.includes(c.to))
    }
    return result
  })
  return rows
}

export async function eachProject({root,data=here,engine=resolve(here,'../../..'),resourcesOnly=false},visit) {
  const {bus} = await import(pathToFileURL(resolve(engine,'compiler/commands/index.mjs')))
  for (const [group,stem] of frames(resourcesOnly)) {
    const reader = manifestReader(stem.endsWith('/')?join(data,stem):data)
    const read = name=>reader((stem.endsWith('/')?'':stem)+name+'.json')
    const projects = read('projects'), census = read('sites')
    assert.equal(projects.length,census.length)
    for (const [i,project] of projects.entries()) {
      const {repo,rev,lang,cohort} = project
      const {sites,...identity} = census[i]
      assert.deepEqual(identity,{repo,rev,lang,cohort})
      const files = sources(project,root)
      const prefix = Object.keys(files).every(name=>name.startsWith('src/')) ? '' : 'src/'
      const snapshot = Object.fromEntries(Object.entries(files).map(([name,text])=>{
        assert(!name.startsWith('/') && !name.split('/').some(part=>['..','.',''].includes(part)))
        return [prefix+name,text]
      }))
      await fixture(snapshot,async root=>{
        await bus.dispatch('sync',{}, {root})
        const {facts} = await bus.dispatch('facts',{}, {root})
        assert.deepEqual(facts.files.map(f=>f.file).sort(),Object.keys(snapshot).sort(),repo)
        const ask = (name,args={},options={})=>bus.dispatch(name,args,{root,...options})
        await visit({group,repo,rev,lang,cohort,inputs:digest([project,sites]),sites,facts,prefix,ask,snapshot})
      })
    }
  }
}

async function run() {
  const string = {type:'string'}
  const {values} = parseArgs({options:{root:string,out:string,data:string,engine:string,dump:string,
    resourcesOnly:{type:'boolean'},deferred:{type:'boolean'},operations:{type:'boolean'}}})
  const {root,out,dump} = values
  assert(root && out,'Pass --root <source mirrors> --out <new receipt.json>')
  const receipt = {version:3,projects:[]}
  if (values.deferred) receipt.deferred = true
  if (values.operations) receipt.operations = true
  if (dump) mkdirSync(dump,{recursive:true})
  await eachProject(values,async ({sites,facts,prefix,ask,snapshot,...project})=>{
    if (dump) writeFileSync(join(dump,project.repo.replace('/','--')+'.json'),json(facts))
    const {projection} = await ask('projection')
    const rows = predictions(facts,sites,prefix,projection,snapshot,values)
    receipt.projects.push({...project,errors:facts.parseErrors.map(e=>[e.site,e.code]),rows})
    console.log(project.repo,rows.length,'sites,',facts.parseErrors.length,'errors')
  })
  const body = json(receipt)
  writeFileSync(out,body,{flag:'wx'})
  console.log(hash(body),out)
}

if (process.argv[1]===fileURLToPath(import.meta.url)) await run()
