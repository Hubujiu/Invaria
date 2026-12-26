import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { access, metadata } from './index/store.mjs'
import { revision } from './index/inventory.mjs'
import { builtin, defined, structure, variants } from './architecture.mjs'
import { accepted } from './facts.mjs'
import { evaluate } from './ops/rules.mjs'
import { locate } from './obligations.mjs'
import { matches, moduleFor, outside, policyFor, splitSymbol } from './policy.mjs'
import { readBundle, restore } from './transfer.mjs'
import { ensure, hash } from './util.mjs'

const unique = iterable=>[...new Set(iterable)].sort()
const diff = (a,b)=>unique([...a.keys(),...b.keys()]).filter(k=>JSON.stringify(a.get(k))!==JSON.stringify(b.get(k)))
const change = (a,b,k)=>!a.has(k)?'added':!b.has(k)?'deleted':'modified'
const key = r=>r.variant+'/'+r.ruleId

// Capture only comparable evidence, never whole file bodies or cached ASTs.
// A policy rotation can make the previous rule text unavailable. In that
// case compare the actual file/claim states but leave the prior gate unknown.
export function capture({db,head,policy}) {
  const meta=metadata(head)
  const files=new Map(db.prepare("SELECT file,mode,sha,issue FROM files WHERE issue IS NOT 'deleted' ORDER BY file")
    .all().map(f=>[f.file,f]))
  const symbols=new Map()
  for (const {sid,name,file,data} of db.prepare('SELECT sid,name,file,data FROM symbols ORDER BY file,pos').iterate()) {
    const {owner,syntax,signature}=JSON.parse(data)
    if (!symbols.has(sid)) symbols.set(sid,{file,name:[...owner,name].join('.'),bodies:[]})
    symbols.get(sid).bodies.push([syntax,signature])
  }
  const claims=new Map(db.prepare('SELECT id,review,applicability,reasons,proof FROM claims ORDER BY id').all()
    .map(r=>[r.id,{status:r.applicability==='current'?r.review:'stale',reasons:JSON.parse(r.reasons),proof:hash(r.proof)}]))
  const entries=new Set(), entities=new Map(), graphs=[], facts=new Map()
  let check=null
  if (policy) {
    check=evaluate({db,head,policy})
    for (const rule of policy.rules) if (rule.kind==='entrypoints') for (const file of rule.paths) entries.add(file)
    for (const [name,entity] of Object.entries(policy.entities)) {
      entities.set(name,{file:splitSymbol(entity.binding)[0],id:locate(db,entity.binding)?.id})
    }
    for (const f of accepted(db)) {
      const source=symbols.get(f.subject)?.file, target=symbols.get(f.target)?.file
      if (f.predicate==='route') entries.add(source)
      facts.set(f.id,{source,target,symbol:f.target,context:f.context,coverage:f.coverage})
    }
    for (const variant of variants(policy)) {
      if (!defined(policy,variant)) { graphs.push({variant,missing:true}); continue }
      const {links}=structure(db,policy,variant)
      const reverse=[], resolutions=new Map()
      let open=0
      for (const link of links) {
        const {file,target,gap,candidates,id,request,kind}=link
        if (!resolutions.has(file)) resolutions.set(file,[])
        resolutions.get(file).push([kind,request,target,gap,candidates])
        if (gap) open++
        if (builtin(link)) continue
        for (const to of target ? [target] : candidates ?? []) reverse.push({file,to,id,gap})
      }
      if (variant==='default') {
        for (const [claim,f] of facts) {
          if (f.coverage==='witness') reverse.push({file:f.source,to:f.target,claim,context:f.context})
        }
      }
      graphs.push({variant,open,resolutions,incoming:Map.groupBy(reverse,e=>e.to)})
    }
  }
  return {meta,files,symbols,claims,entries,entities,graphs,facts,check,policy}
}

function affectedRules(view,paths) {
  if (!view.check) return []
  return view.check.rules.filter(({kind,scope})=>{
    const domain=kind.endsWith('Imports')?scope.from:scope.domain
    return paths.some(file=>matches(file,domain) && !scope.except?.includes(file) ||
      kind==='forbidImports' && matches(file,scope.to))
  }).map(key)
}

// Never join two revisions or two build profiles to invent a path. Reachability
// here is a reason to inspect a file. It is not a runtime execution witness.
export function impact(before,after) {
  if (!before) return {baseline:null,coverage:'open',gaps:['no-previous-view']}
  const views = [before,after]
  const files=diff(before.files,after.files)
  const symbols=diff(before.symbols,after.symbols).map(id=>{
    const {file,name}=after.symbols.get(id) ?? before.symbols.get(id)
    return {id,file,name,change:change(before.symbols,after.symbols,id)}
  })
  const claims=diff(before.claims,after.claims).map(id=>({id,before:before.claims.get(id) ?? null,
    after:after.claims.get(id) ?? null}))
  const [oldRules,newRules]=views.map(v=>new Map(v.check?.rules.map(r=>[key(r),r])))
  const rules=before.check ? diff(oldRules,newRules).map(id=>({id,before:oldRules.get(id)?.truth ?? null,
    after:newRules.get(id)?.truth ?? null})) : []
  const relinked=new Set(), possible=new Map(), gaps=[]
  if (!before.check) gaps.push({reason:'previous-policy-unavailable'})
  for (const a of before.graphs) {
    const b=after.graphs.find(g=>g.variant===a.variant)
    if (!a.resolutions || !b?.resolutions) continue
    for (const file of diff(a.resolutions,b.resolutions)) if (!files.includes(file)) relinked.add(file)
  }
  const modules = paths=>unique(views.flatMap(v=>v.policy ? paths.map(f=>moduleFor(v.policy,f)).filter(Boolean):[]))
  const entrypoints=paths=>paths.filter(file=>views.some(v=>v.entries.has(file)))
  const entities = paths=>unique(views.flatMap(v=>[...v.entities].filter(([,e])=>paths.includes(e.file)).map(([n])=>n)))
  const changedSymbols=new Set(symbols.map(s=>s.id))
  const exactEntities=before.policy ? unique([...diff(before.entities,after.entities),...views.flatMap(v=>
    [...v.entities].filter(([,e])=>changedSymbols.has(e.id)).map(([n])=>n))]):[]
  const inferred=new Set(), changed=new Set(files), structural=new Set(), review=new Set()
  for (const v of views) {
    const sources = new Set()
    for (const {id} of claims) {
      const fact=v.facts.get(id)
      if (!fact) continue
      sources.add(fact.source)
      for (const [name,e] of v.entities) if (e.id===fact.symbol) inferred.add(name)
      if (!changed.has(fact.source)) {
        review.add(fact.source)
        if (!possible.has(fact.source)) possible.set(fact.source,{reason:'knowledge-change',claim:id,view:v.meta.view})
      }
    }
    for (const graph of v.graphs) {
      const {variant,open,incoming}=graph
      const context={view:v.meta.view,variant}
      if (graph.missing) { gaps.push({...context,reason:'missing-variant'}); continue }
      if (open) gaps.push({...context,reason:'unresolved-links',count:open})
      // Partition reachability by the evidence it needs. A withdrawn
      // approval can trigger re-review far beyond the raw import graph.
      function walk(seeds,allow,group) {
        const reached=new Set(seeds)
        for (const target of reached) for (const edge of incoming.get(target) ?? []) {
          if (reached.has(edge.file) || !allow(edge)) continue
          reached.add(edge.file)
          if (changed.has(edge.file)) continue
          if (group) group.add(edge.file)
          if (!possible.has(edge.file) || group===structural) possible.set(edge.file,{...context,...edge})
        }
      }
      walk(changed,e=>!e.gap && !e.claim,structural)
      walk([...changed,...sources],e=>!e.gap,review)
      walk([...changed,...sources,...relinked],()=>true)
    }
  }
  for (const file of relinked) possible.set(file,{reason:'resolution-changed'})
  const nearby=unique(possible.keys())
  const affected=new Set([...files,...nearby]), revised=new Set(claims.map(c=>c.id))
  const certain={files,edits:files.map(file=>({file,change:change(before.files,after.files,file)})),
    symbols,modules:modules(files),entrypoints:entrypoints(files),entities:exactEntities,rules,claims,relinked:unique(relinked)}
  const potential={
    byCause:{structural:unique(structural),knowledge:nearby.filter(f=>!structural.has(f) && review.has(f)),
      unresolved:nearby.filter(f=>!structural.has(f) && !review.has(f))},
    files:nearby,via:nearby.map(file=>({file,...possible.get(file)})),
    modules:modules(nearby).filter(m=>!certain.modules.includes(m)),entrypoints:entrypoints(nearby),
    symbols:unique(views.flatMap(v=>[...v.symbols].filter(([id,s])=>!changedSymbols.has(id) && affected.has(s.file)).map(([id])=>id))),
    claims:unique(views.flatMap(v=>[...v.facts].filter(([id,f])=>!revised.has(id) &&
      (affected.has(f.source) || affected.has(f.target))).map(([id])=>id))),
    entities:unique([...entities([...affected]),...inferred]).filter(n=>!certain.entities.includes(n)),
    rules:unique(views.flatMap(v=>affectedRules(v,[...files,...nearby]))).filter(k=>!rules.some(r=>r.id===k))
  }
  return {baseline:before.meta.view,view:after.meta.view,certain,possible:potential,gaps,coverage:'open',
    meaning:'Changed source, binding, claim and gate evidence. Possible dependents require review. Dynamic paths may be missing.'}
}

export async function compare(root,args,gate) {
  root=fs.realpathSync(root)
  const base=revision(root,args.base), head=revision(root,args.head ?? 'HEAD')
  const policy=args.policy
  const {policyHash}=policyFor(root,policy)
  const temp=fs.realpathSync(os.tmpdir())
  ensure(outside(root,temp),'INVALID_CACHE','Use a temporary directory outside the repository')
  const dir=fs.mkdtempSync(path.join(temp,'invaria-compare-'))
  try {
    const state=path.join(dir,'state')
    if (args.bundle || args.digest) {
      ensure(policy,'POLICY_REQUIRED','Provide the trusted policy for the base history')
      await restore(root,{...args,state,ref:base})
    }
    const before=await access(root,{state,ref:base,policy},'check',capture)
    const after=await access(root,{state,ref:head,policy},'check',capture)
    ensure(revision(root,args.base)===base && revision(root,args.head ?? 'HEAD')===head,
      'SOURCE_CHANGED','A compared revision moved during the check')
    ensure([before.meta.policyHash,after.meta.policyHash,policyFor(root,policy).policyHash].every(h=>h===policyHash),
      'POLICY_CHANGED','Changed trust input')
    if (args.bundle) readBundle(root,args)
    const delta=impact(before,after)
    const pair={base:before.meta,head:after.meta,history:args.bundle?'verified-base':'cold'}
    return gate ? {...pair,...after.check,previous:before.check,impact:delta} : {...pair,...delta}
  } finally { fs.rmSync(dir,{force:true,recursive:true}) }
}
