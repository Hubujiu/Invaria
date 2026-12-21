import { compare, config, hash, safePart, strictJSON } from './snapshot.mjs'
import { release, seal } from './verdict.mjs'
import { writeIndex, witness } from './paths.mjs'
import { validateBoundaries, enforceBoundaries } from './dependencies.mjs'
import { validateContracts, enforceContracts } from './contracts.mjs'

export const policyFields=['modules','entities','dependencies','layers','acyclic','contracts']

const name = /^\p{L}[\p{L}\p{N}\p{M}_-]*$/u
const symbolName = /^[\p{L}_$][\p{L}\p{N}\p{M}_$.]*$/u
function identifier(raw,prefix) {
  const safe=raw.replace(/[^\p{L}\p{N}\p{M}_-]+/gu,'_')
  return name.test(safe)?safe:prefix+safe
}
function anchor(key) {
  if (typeof key !== 'string') return false
  const [prefix, symbol, extra] = key.split('#')
  return extra === undefined && !!symbol && symbolName.test(symbol) &&
    prefix.split('/').every(safePart)
}
const record = x => x && typeof x === 'object' && !Array.isArray(x)
function requireValue(test, message) {
  if (!test) throw Error(config + ' — ' + message)
}

export function policyOf(text, sourceRoots=['src']) {
  requireValue(text, 'missing policy')
  const policy = strictJSON(text)
  requireValue(record(policy) && Object.keys(policy).every(k=>policyFields.includes(k)) && record(policy.modules) &&
    record(policy.entities) && Object.keys(policy.entities).length, 'expected modules and at least one entity')
  const roots = []
  for (const [id, dirs] of Object.entries(policy.modules)) {
    const paths = Array.isArray(dirs) ? dirs : [dirs]
    requireValue(name.test(id) && paths.length, 'invalid module ' + id)
    for (const root of paths) {
      requireValue(typeof root === 'string' && sourceRoots.some(d=>root===d+'/*' ||
        (sourceRoots.length>1 && root===d) || (root.startsWith(d+'/') && root.split('/').every(safePart))) &&
        !roots.some(x => (root + '/').startsWith(x + '/') || (x + '/').startsWith(root + '/')), 'invalid or overlapping root ' + root)
      roots.push(root)
    }
  }
  const seen = new Set()
  for (const [id, rule] of Object.entries(policy.entities)) {
    requireValue(name.test(id) && record(rule) && Object.keys(rule).length === 3 &&
      anchor(rule.binding) && !seen.has(rule.binding) &&
      typeof rule.owner === 'string' && Object.hasOwn(policy.modules, rule.owner) &&
      Array.isArray(rule.public) && rule.public.length && new Set(rule.public).size === rule.public.length &&
      rule.public.every(p => typeof p === 'string' && (symbolName.test(p) || anchor(p))), 'invalid entity ' + id)
    seen.add(rule.binding)
  }
  const checks={record,name,requireValue}
  validateBoundaries(policy,checks)
  validateContracts(policy,checks)
  return policy
}

const policySite = { file: config, line: 1, column: 1 }
function notes(input) {
  try { return strictJSON(input.guide ?? '{}') } catch { return null }
}
function annotate(m,guide) {
  const note = guide && Object.hasOwn(guide, m.id) && guide[m.id]
  if (typeof note?.title === 'string') m.title = note.title
  m.note = note && note.digest === m.digest && typeof note.title === 'string' && typeof note.text === 'string'
    ? { state: 'current', title: note.title, text: note.text }
    : { state: !guide || note ? 'stale' : 'missing' }
}
export function project(input, facts, baseline) {
  if(!facts.variants)return projectBuild(input,facts,baseline)
  const {variants,...primary}=facts
  const model=projectBuild(input,primary,baseline,'default')
  // Only verdicts are aggregated. Each path, alias, ownership surface and
  // comparison is computed in a single, mutually consistent source graph.
  model.variant='default'
  model.variants=[]
  model.checks=[]
  const diagnostics=[]
  function include(id,view) {
    const verification=view.contracts?.filter(c=>c.verification).map(({id,verification:v})=>
      ({id,state:v.state,...(v.reason&&{reason:v.reason})}))
    model.checks.push({id,findings:view.diagnostics.length,skipped:view.facts.skipped?.length??0,
      calls:view.counts.calls,engine:view.facts.engine,...(verification?.length&&{verification})})
    const remap=new Map()
    for(const d of view.diagnostics) {
      const key=id==='default'?d.id:hash(id+'#'+d.id).slice(0,16)
      diagnostics.push({...d,id:key,variant:id})
      if(d.id!==key)remap.set(d.id,key)
    }
    if(remap.size)for(const e of view.edges)for(const site of e.evidence)
      if(remap.has(site.diagnostic))site.diagnostic=remap.get(site.diagnostic)
  }
  include('default',model)
  for(const {id,facts} of variants) {
    const prior=baseline?.variants?.find(v=>v.variant===id)
    const view=projectBuild(input,facts,prior,id)
    include(id,view)
    const {modules,entities,edges,counts,boundaries,contracts,verificationInputs}=view
    model.variants.push({variant:id,facts,modules,entities,edges,counts,boundaries,contracts,verificationInputs})
  }
  // One reviewed explanation covers all declared builds. A cross-module
  // dependency introduced only in a secondary build must invalidate it too.
  const guide=notes(input)
  for(const [i,m] of model.modules.entries()) {
    const views=[m,...model.variants.map(v=>v.modules[i])]
    const digest=hash(JSON.stringify(views.map(v=>v.digest)))
    for(const view of views) {
      view.digest=digest
      annotate(view,guide)
    }
  }
  model.diagnostics=diagnostics
  return seal(model)
}

// Hints for reviewers never enter writeIndex or the edge list. Classify
// only unambiguous physical declarations under this specific policy. A PR
// may project the same source facts with a different proposed entry list.
function labelAlternatives(diagnostics, facts, home, entities) {
  const pending=diagnostics.filter(d=>d.proof?.candidates)
  if(!pending.length)return
  const position=s=>s.file+':'+s.line+':'+s.column
  const bySite=new Map()
  for(const fn of facts.symbols)if(fn.kind==='function') {
    const k=position(fn)
    bySite.set(k,bySite.has(k)?null:fn.id)
  }
  const owners=new Set(entities.map(e=>e.owner))
  const entries=new Set(entities.flatMap(e=>e.targets))
  for(const d of pending) {
    const candidates=d.proof.candidates.map(site=>{
      const owner=home.get(site.file), id=bySite.get(position(site))
      if(!id || !owners.has(owner) || home.get(d.file)===owner)return site
      return {...site,target:id,owner,surface:entries.has(id)?'entry':'private'}
    })
    d.proof={...d.proof,candidates}
    d.message=candidates.some(c=>c.surface==='private')
      ? '调用目标尚未确定，候选方法中有未公开的所有者接口。请核对选择条件。'
      : '调用目标尚未确定，请核对各个候选声明。'
  }
}

function projectBuild(input, facts, baseline, variant) {
  const policy = policyOf(input.policy,input.sourceRoots??['src'])
  const modules = Object.entries(policy.modules).map(([id, dirs]) => ({ id, roots: [dirs].flat(), files: [] }))
  const entities = [], diagnostics = [], relations = new Map()
  const home = new Map()
  const symbols = new Map(facts.symbols.map(s => [s.id, s]))
  const occurrences = new Map()
  function report(rule, loc, message, entity, status = 'unknown') {
    const { file, line, column, from } = loc
    const identity=[rule, entity, file, from, loc.method, message]
    if(loc.proof?.candidates)identity.push(loc.proof.candidates.map(c=>c.file+'#'+c.name).sort())
    const signature = JSON.stringify(identity)
    const count = occurrences.get(signature) ?? 0
    occurrences.set(signature, count + 1)
    const d = { id: hash(signature + count).slice(0, 16), rule, status, entity, file, line, column, message }
    if(loc.proof)d.proof=loc.proof
    diagnostics.push(d)
    return d
  }
  for (const file of Object.keys(input.sources).sort()) {
    const m = modules.find(m => m.roots.some(root => root.endsWith('/*')
      ? file.slice(0,file.lastIndexOf('/')) === root.slice(0,-2) : file.startsWith(root + '/')))
    if (m) { m.files.push(file); home.set(file, m.id) }
    else report('UNOWNED', { file, line: 1, column: 1 }, '源码未归入任何模块')
  }
  for (const m of modules) if (!m.files.length) report('EMPTY', policySite, '模块没有源码 ' + m.id)
  for (const p of facts.problems) report('UNRESOLVED', p, p.message)
  function link(a, b, kind, fact) {
    if (!a || !b || a === b) return
    const key = a + ':' + b
    if (!relations.has(key)) relations.set(key, { from: a, to: b, evidence: [] })
    const evidence = { kind, ...fact }
    relations.get(key).evidence.push(evidence)
    return evidence
  }
  let internalCalls = 0
  const callEvidence = new Map()
  for (const call of facts.calls) {
    const a = home.get(call.file), b = home.get(symbols.get(call.to)?.file)
    if (a && a === b) internalCalls++
    callEvidence.set(call, link(a, b, 'call', call))
  }
  // A logical reference resolves to ONE definition, possibly exposed by
  // several equivalent re-exports. Never pick the first of conflicting IDs.
  const exposed = new Map(), byBinding = new Map()
  for (const a of facts.accesses) {
    if (!byBinding.has(a.binding)) byBinding.set(a.binding, [])
    byBinding.get(a.binding).push(a)
  }
  for (const [key, target] of Object.entries(facts.exports)) {
    const [file, name] = key.split('#')
    const logical = home.get(file) + '#' + name
    if (!exposed.has(logical)) exposed.set(logical, new Map())
    const choices = exposed.get(logical)
    if (!choices.has(target)) choices.set(target, [])
    choices.get(target).push(key)
  }
  const allowedByOwner = new Map()
  const bound = new Set()
  for (const [id, rule] of Object.entries(policy.entities)) {
    const { owner } = rule
    const base = modules.find(m => m.id === owner).roots[0].replace(/\/\*$/, '')
    const [storeName] = rule.binding.split('#')
    const logical = Object.hasOwn(policy.modules, storeName)
    const matches = exposed.get(rule.binding)
    const binding = logical ? (matches?.size === 1 ? [...matches.keys()][0] : rule.binding) :
      facts.exports[rule.binding] ?? rule.binding
    const data = symbols.get(binding)
    const store = home.get(data?.file)
    requireValue(!bound.has(binding), 'duplicate entity for ' + binding)
    bound.add(binding)
    if (data?.kind !== 'state' || !store || (logical ? store !== storeName :
        !facts.exports[rule.binding] || data.file !== storeName))
      report('BINDING', policySite, '受保护状态必须唯一绑定到模块导出的声明 ' + rule.binding, id)

    const entries = [], targets = []
    if (!allowedByOwner.has(owner)) allowedByOwner.set(owner, new Set())
    for (const ref of rule.public) {
      const qualified=ref.includes('#')
      const physical=qualified ? [base+'/'+ref,ref].filter(k=>facts.exports[k] && home.get(k.split('#')[0])===owner) : []
      const key = qualified ? physical[0]??ref : owner + '#' + ref
      const candidates = exposed.get(key)
      const [target, aliases] = qualified ? [physical.length===1?facts.exports[key]:null, physical] :
        candidates?.size === 1 ? [...candidates.entries()][0] : [null, []]
      const entry = symbols.get(target)
      if (entry?.kind !== 'function' || home.get(entry.file) !== owner) {
        report('ENTRY', policySite, '公开入口必须唯一绑定到所有者函数 ' + key, id)
      } else {
        for (const alias of aliases) allowedByOwner.get(owner).add(alias)
      }
      entries.push(aliases.includes(target) ? target : aliases[0] ?? key)
      targets.push(target)
    }
    entities.push({ id, owner, store, binding, entries, targets })
    for (const site of byBinding.get(binding) ?? []) {
      const source = home.get(site.file)
      const breach = site.kind === 'write' && source !== owner
      link(source, store, site.kind, { ...site, entity: id, breach })
      if (site.kind === 'unknown')
        report('UNCERTAIN', site, '无法判定 ' + id + ' 的访问方式，请使用可静态解析的操作', id)
      if (breach)
        report('OWNER_WRITE', site, source + ' 越权写入 ' + id + '，请改用 ' + owner + ' 的公开入口', id, 'violation')
    }
  }

  const { paths, external } = writeIndex(facts, home, symbols)
  const previous = new Map(baseline?.entities.map(e=>[e.id,e]))
  // Imports use the union of public names. Effects are scoped to each entity.
  for (const owner of new Set(entities.map(e => e.owner))) {
    const rules = entities.filter(e => e.owner === owner)
    const allowed = allowedByOwner.get(owner)
    const allowedTargets = new Set(rules.flatMap(e => e.targets)
      .filter(t=>home.get(symbols.get(t)?.file)===owner))
    const linkedReferences = new Set()
    for (const e of rules) {
      const pathFor = paths(e)
      const old = previous.get(e.id)
      e.paths = e.targets.map((target, i) => {
        const trace = pathFor(target)
        const fn = symbols.get(target)
        if (!trace && fn && old?.paths[i]) {
          report('LOST_WRITE_PATH', fn, '入口 ' + e.entries[i] + ' 到 ' + e.id +
            ' 的写入路径已无法确认，请核对调用链', e.id)
        }
        return trace
      })
      for (const ref of facts.references ?? []) {
        const trace=pathFor(ref.to)
        if (!trace) continue
        // A callback table may leave the owner without a visible call site.
        // Retain the reference, never invent a call or silently grant access.
        const label=ref.context==='callback'?'间接引用':'回调表'
        const d=report('UNCERTAIN',ref,label+' '+ref.container+' 指向可写入 '+e.id+' 的函数，需核实实际入口',e.id)
        d.trace=[ref,...witness(facts,trace)]
        link(home.get(ref.file),owner,'reference',{...ref,breach:true,diagnostic:d.id})
        linkedReferences.add(ref)
      }
      for (const target of allowedTargets) {
        if (e.targets.includes(target)) continue
        const trace = pathFor(target)
        if (!trace) continue
        const steps = witness(facts, trace)
        const d = report('ENTRY_SCOPE', steps[0], '公开入口 ' + target + ' 未获授权写入 ' + e.id,
          e.id, 'violation')
        d.trace = steps
        for (const i of external.get(target) ?? []) {
          const evidence = callEvidence.get(facts.calls[i])
          if (evidence) { evidence.breach = true; evidence.diagnostic = d.id }
        }
      }
    }
    const rejected = new Set()
    for (const dep of facts.imports) {
      if (dep.typeOnly) continue
      if (home.get(dep.target) !== owner || home.get(dep.file) === owner) continue
      for (const key of dep.names) {
        if (allowed.has(dep.target + '#' + key)) continue
        const uncertain = key === '*'
        const ref = dep.target + '#' + key
        rejected.add(dep.file + ':' + (facts.exports[ref] ?? ref))
        report(uncertain ? 'UNCERTAIN' : 'PRIVATE_ENTRY', dep, '未通过公开入口引用 ' + dep.target + '#' + key,
          rules[0].id, uncertain ? 'unknown' : 'violation')
        link(home.get(dep.file), owner, 'import', { ...dep, breach: true })
      }
    }
    // A resolved address can expose a private function even if it never
    // writes. Check the same surface as a call, without inventing a call or
    // repeating a rejected import. A possible write remains a separate issue.
    const privateUse = site => home.get(symbols.get(site.to).file) === owner &&
      home.get(site.file) !== owner && !allowedTargets.has(site.to) && !rejected.has(site.file + ':' + site.to)
    for (const ref of facts.references ?? []) {
      if (!privateUse(ref)) continue
      const d = report('PRIVATE_ENTRY', ref, '未通过公开入口引用 ' + ref.to, rules[0].id, 'violation')
      if (!linkedReferences.has(ref))
        link(home.get(ref.file), owner, 'reference', { ...ref, breach: true, diagnostic: d.id })
    }
    for (const call of facts.calls) {
      if (!privateUse(call)) continue
      report('PRIVATE_ENTRY', call, '未通过公开入口调用 ' + call.to, rules[0].id, 'violation')
      const evidence = callEvidence.get(call)
      if (evidence) evidence.breach = true
    }
  }
  const boundaries=enforceBoundaries(policy,{facts,home,symbols,report,link})
  const contracts=enforceContracts(policy,{entities,symbols,input,report,policySite,variant})
  labelAlternatives(diagnostics,facts,home,entities)
  diagnostics.sort((a, b) => compare(a.file, b.file) || a.line - b.line || a.column - b.column || compare(a.id, b.id))
  const edges = [...relations.values()].sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to))
  const guide=notes(input)
  for (const m of modules) {
    // Bind commentary to reviewed code, relevant cross-module evidence and policy.
    const context = edges.filter(e => e.from === m.id || e.to === m.id)
    m.digest = hash(JSON.stringify([facts.engine, policy, m.files.map(f => [f, input.sources[f]]), context]))
    annotate(m,guide)
  }
  const sources = Object.fromEntries(Object.keys(input.sources).sort().map(f=>[f,input.sources[f]]))
  return seal({ schema: 2, compiler:release, revision: input.revision, digest: input.digest, policyHash: hash(input.policy),
    ...(input.sourceRoots?{sourceRoots:input.sourceRoots}:{}),
    ...(input.analysis===undefined?{}:{analysisHash:hash(input.analysis)}),
    sources, facts, modules, entities, edges, diagnostics,...(boundaries && {boundaries}),...contracts,
    counts: { files: home.size, calls: facts.calls.length, internalCalls, edges: edges.length } })
}

// A proposal only. Inferred folders and observed writes never become enforcement by themselves.
export function draft(facts, sources, sourceRoots=['src']) {
  // A root-level bootstrap is common across languages. src/* covers direct
  // children only and cannot silently absorb a new, unreviewed subtree.
  const folder = file=>{
    if(sourceRoots.length>1) return sourceRoots.find(d=>file.startsWith(d+'/'))
    const d=sourceRoots[0], rest=file.slice(d.length+1)
    return d+'/'+(rest.includes('/')?rest.split('/')[0]:'*')
  }
  const paths=[...new Set(Object.keys(sources).sort().map(folder))]
  const ids=new Map(), reserved=new Set()
  for(const p of paths) {
    if(!p) throw Error('Missing source root for draft')
    const leaf=p.split('/').at(-1)
    let id=leaf==='*'?'root':identifier(leaf,'module')
    while(reserved.has(id) || (leaf==='*' && paths.includes(sourceRoots[0]+'/'+id)))id+='_'
    ids.set(p,id)
    reserved.add(id)
  }
  const moduleOf = file => ids.get(folder(file.split('#')[0]))
  const modules = Object.fromEntries(paths.map(p=>[ids.get(p),p]))
  const entities = Object.create(null)
  // Propose only exports whose declaration is in the same module. A consumer
  // re-exporting someone else's state cannot make itself the storage module.
  const exposed = new Map(), choices = new Map()
  for (const [key,target] of Object.entries(facts.exports)) {
    const name=moduleOf(key)+'#'+key.split('#')[1]
    if(!choices.has(name))choices.set(name,new Set())
    choices.get(name).add(target)
    if (moduleOf(key) !== moduleOf(target)) continue
    if (!exposed.has(target)) exposed.set(target, [])
    exposed.get(target).push(key)
  }
  function reference(s) {
    const module=moduleOf(s.file), names=exposed.get(s.id)
    const short=names.map(k=>k.split('#')[1]).filter(n=>choices.get(module+'#'+n)?.size===1)
    const logical=short.includes(s.name)?s.name:short[0]
    if(logical)return s.kind==='state'?module+'#'+logical:logical
    // A repeated exported name within one module requires a physical anchor.
    const key=names.includes(s.id)?s.id:names[0]
    return s.kind==='state'?key:key.slice(modules[module].replace(/\/\*$/,'').length+1)
  }
  const external = new Set(), callers = new Map()
  for (const c of facts.calls) {
    if (moduleOf(c.file) !== moduleOf(c.to)) external.add(c.to)
    else {
      if (!callers.has(c.to)) callers.set(c.to, [])
      callers.get(c.to).push(c.from)
    }
  }
  for (const state of facts.symbols.filter(s => s.kind === 'state' && exposed.has(s.id))) {
    const writes = facts.accesses.filter(a => a.binding === state.id && a.kind === 'write')
    const owners = new Set(writes.map(w => moduleOf(w.file)))
    const owner = owners.size === 1 ? [...owners][0] : null
    // Walk backwards within the owner. Don't grant every externally invoked
    // function rights over every entity in a multi-entity module.
    const reach = new Set(writes.map(w => w.from))
    for (const id of reach) for (const from of callers.get(id) ?? []) reach.add(from)
    const api = facts.symbols.filter(s => s.kind === 'function' && moduleOf(s.file) === owner &&
      reach.has(s.id) && external.has(s.id) && exposed.has(s.id))
    const binding=reference(state)
    const symbol=identifier(binding.split('#')[1],'entity')
    const preferred=Object.hasOwn(entities,symbol)?moduleOf(state.file)+'_'+symbol:symbol
    let key=preferred, number=1
    while(Object.hasOwn(entities,key))key=preferred+'_'+(++number)
    entities[key] = { binding, owner, public: [...new Set(api.map(reference))] }
  }
  return { modules, entities: { ...entities } }
}
