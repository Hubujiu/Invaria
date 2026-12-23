import { bySite, compare, digest, ensure, group, hash, siteOf, stable, unique } from './util.mjs'
import { resumptions } from './schema.mjs'
import { invalidateMethods } from './methods.mjs'
import { activationReader, iteratorInputs } from './activation.mjs'
import { guardDispatch } from './dispatch.mjs'
import { memberLineage, instanceInputs } from './lineage.mjs'
import { projectedWrites } from './import-writes.mjs'
import { inputCoverage } from './input-coverage.mjs'
import { resultInputs, markReturnGaps } from './result-inputs.mjs'
import { composePath, losesRoot, pathOrigins } from './path-origin.mjs'
import { pathRoles } from './path-roles.mjs'
import { callbackUses } from './callbacks.mjs'
import { resultEffects } from './access-contract.mjs'
import { defaultInputs } from './default-inputs.mjs'

// A value graph and a call graph answer different questions. A function
// arriving in a parameter, a returned value or a registry slot can explain
// an observed dispatch. It does not prove the function ran, in which order,
// or whether a registration is still active.
const location = (from,site) => [from,site.line,site.column,site.end ?? site.line].join('\0')
const slot = (owner,index)=>JSON.stringify([owner,index])
const point = row=>location(row.from,row)
const push = (index,key,value)=>{
  if (!index.has(key)) index.set(key,[])
  index.get(key).push(value)
}
const identity = ({file,line,column,end,expressionHash,producerSite,...record})=>record
const sourceId = value=>value.symbol ?? value.registry ?? value.result ?? value.owner
const useGuards = ({guards,sourceGuards})=>sourceGuards ? [...(guards ?? []),...sourceGuards] : guards
// A path constructed relative to a directory does not identify a single
// file in that directory. Preserve the weaker identity through all hops.
const pathKind = (left,right)=>left==='directory' || right==='directory' ? 'directory' :
  left==='path' ? right ?? left : left ?? right

// Frameworks can consume values through implicit protocols. Let an
// explicit consumption select a registered body without treating every
// inline scope (closures, defaults, callbacks) as executable.
export function deferredBodies(language) {
  let bodies
  return (producer,protocol)=>{
    if (!bodies) {
      bodies = new Map()
      for (const {ir} of language.values()) for (const row of ir.syntax?.flow ?? []) {
        if (row.kind==='store' && row.channel==='iterator') push(bodies,slot(row.from,row.key),row.value.symbol)
      }
    }
    return unique(bodies.get(slot(producer,protocol)) ?? [])
  }
}

// A producer's own effects do not account for later use of its return
// value. Record the producer/body relation without manufacturing a call.
// Retain forwarding edges once per site, even through recursive wrappers.
function returnedBodies(inputs,symbols,resolve,facts,invocations,conflicts) {
  const entries = [], forwarded = new Map(), seen = new Set(), queue = []
  function remember(edge) {
    entries.push(edge)
    if (seen.has(edge.from)) return
    seen.add(edge.from)
    queue.push(edge.from)
  }
  for (const row of inputs) {
    const {kind,from,value} = row
    if (kind==='store' && row.channel==='iterator') {
      remember({...siteOf(row),from,to:value.symbol,consumption:row.key})
    } else if (kind==='result' && value.result && !value.awaited && !value.resourceKind) {
      if (row.sourceGuards && !conflicts(row.sourceGuards).next().done) continue
      const to = resolve(value.result,value.imported)
      if (symbols.get(to)?.kind!=='function') continue
      const edge = {...siteOf(row),from,to}
      if (symbols.get(to).execution==='await') remember({...edge,consumption:'await'})
      else push(forwarded,to,{...edge,consumption:'forward'})
    }
  }
  for (const producer of queue) for (const edge of forwarded.get(producer) ?? []) remember(edge)
  // A later review can identify the producer returned by a dynamic call.
  // Retain the exact operation and only its upstream return chain. No
  // candidate or review from L1 is needed to construct these syntax facts.
  const dynamic = new Set()
  for (const u of facts.uncertainties) {
    if (u.subject.kind!=='call' || !['may-call','unknown-effect'].includes(u.subject.effectBound)) continue
    const expressions = invocations.get(location(u.enclosing,u.site))
    if (!expressions) continue
    const sha = u.reason.expressionHash ?? (u.reason.expression && hash(u.reason.expression))
    if (expressions.includes(sha)) {
      u.returnedCall = true
      dynamic.add(u.enclosing)
    }
  }
  const transfers = []
  for (const producer of dynamic) for (const edge of forwarded.get(producer) ?? []) {
    if (seen.has(producer)) continue
    transfers.push(edge)
    dynamic.add(edge.from)
  }
  if (transfers.length) facts.returnTransfers = transfers.sort(bySite)
  return entries.sort(bySite)
}

// Run only on per-variant language inputs and already linked *static* calls.
// All indexes are thrown away after sealing. Changes to a caller, import or
// third-file registration are visible even when the callee came from cache.
export function bindValueFlow(facts,language,dependency,observe,makeDependency) {
  const inputs = [], operations = [], consumers = [], replacements = [], members = [], uses = new Map()
  const invocations = new Map(), callbacks = []
  for (const {ir,plugin} of language.values()) for (const row of ir.syntax?.flow ?? []) {
    if (row.callback) callbacks.push({row,plugin})
    if (row.memberView) members.push(row)
    else if (row.value.invocation) push(invocations,point(row),row.value.invocation)
    else if (row.operation) {
      if (row.operation.certainty==='open') operations.push({row,plugin})
    } else if (row.kind==='replace') replacements.push({row,plugin})
    else if (row.kind==='invoke' && row.channel) consumers.push({row,plugin})
    else if (row.kind==='invoke' || row.kind==='receiver') push(uses,point(row),row)
    else inputs.push(row)
  }
  const deferred = facts.symbols.some(s=>s.execution==='await')
  const guarded = facts.uncertainties.filter(u=>u.evidence.dispatchGuards)
  if (!uses.size && !inputs.length && !operations.length && !replacements.length && !members.length && !deferred && !guarded.length &&
      ![...language.values()].some(({ir})=>ir.syntax?.bases?.length)) return
  const symbols = new Map([...facts.symbols,...facts.resources].map(s=>[s.id,s]))
  const supported = (id,value,kind)=>!value.requiresMethod ||
    symbols.get(id)?.operations?.some(op=>op.method===value.requiresMethod && op.kind===kind)
  const calls = group(facts.calls,point)
  const parameters = new Map(), registries = new Map(), results = new Map()
  const resolve = (id,imported)=>imported ? Object.hasOwn(facts.exports,id) && facts.exports[id] : id
  // A passed protocol can invalidate a consumer or a previously static
  // collection method. It must never enter parameter or result lookup.
  const edits = []
  for (const edit of projectedWrites(members,inputs,symbols,resolve)) {
    const {protocol,plugin,member,sites} = edit
    if (!protocol) edits.push(edit)
    else if (sites.every(s=>language.get(s.file)?.plugin===plugin)) {
      for (const site of sites) replacements.push({plugin,row:{...siteOf(site),from:site.from,
        kind:'replace',key:member,value:{protocol}}})
    }
  }
  const {conflicts,inherited} = memberLineage({language,symbols,resolve,makeDependency,facts,replacements,inputs,members:edits})
  if (guarded.length) guardDispatch(facts,guarded,symbols,conflicts)
  if (deferred || inputs.some(row=>row.channel==='iterator')) {
    const returned = returnedBodies(inputs,symbols,resolve,facts,invocations,conflicts)
    if (returned.length) facts.deferredResults = returned
    // Only the host can mark a resumable body, using a validated producer
    // registration. Its symbol remains distinct from the callable factory.
    for (const {to,consumption} of returned) if (resumptions.includes(consumption)) {
      const body = symbols.get(to)
      ensure(body?.kind==='function' && (!body.execution || body.execution===consumption),
        'PLUGIN_CONTRACT','Conflicting iterator body '+to)
      body.execution = consumption
    }
  }
  // Calling an async producer binds arguments immediately but does not
  // execute its body. Keep the pre-demotion index for those transfers.
  // Only an immediate await of this very call can keep a static call edge.
  const immediate = new Set()
  if (deferred) {
    const keep = new Set()
    for (const {row} of consumers) if (row.direct) {
      const matched = calls.get(point(row))
      const id = resolve(row.value.result,row.value.imported)
      if (matched?.length===1 && matched[0].to===id && symbols.get(id)?.execution==='await') {
        keep.add(matched[0])
        immediate.add(row)
      }
    }
    facts.calls = facts.calls.filter(call=>{
      if (symbols.get(call.to)?.execution!=='await' || keep.has(call)) return true
      facts.references.push({...call,context:'deferred'})
      return false
    })
  }
  const functionInputs = [], linkedArguments = new WeakSet(), conditional = new WeakSet()
  const callers = group(facts.calls,c=>c.to)
  const {inputsFor,omitted} = defaultInputs({language,symbols,parameters,callers,calls,resolve,slot,point,linkedArguments})
  const coverage = inputCoverage(callers,symbols,point,linkedArguments,conditional,omitted)
  const indirect = [], bound = new WeakMap()
  for (const row of inputs) {
    const {kind,from,index} = row
    if (kind==='argument' || kind==='decorate') {
      // f(a)(b) may share a start and end line with f(a). Link the
      // parameter only if the front end independently bound the callee.
      const linked = calls.get(point(row))
      const ref = row.to && resolve(row.to,row.imported)
      const callee = kind==='argument' && linked?.length===1 && ref===linked[0].to && ref
      // A decorator factory can be bound by its lexical declaration even
      // though evaluation of the decorator is an open operation. Keep the
      // weaker origin visible and never add that missing call.
      const declared = kind==='argument' && !linked && row.declared && symbols.get(ref)?.kind==='function' && ref
      const destination = callee || declared
      if (!linked && kind==='argument' && !row.to && row.expressionHash) indirect.push(row)
      if (destination && index!==undefined) {
        const input = {...row,to:destination}
        push(parameters,slot(destination,index),input)
        if (callee) linkedArguments.add(input)
        else if (row.expressionHash) {
          // Keep a conditional input only when an independent, unique
          // invocation identifies this exact declaration and expression.
          // A default, registration, hint or approval cannot supply it.
          const matches = uses.get(point(row))
          const use = matches?.length===1 && matches[0]
          if (use && use.kind==='invoke' && use.value.declared && !use.alternatives &&
              use.expressionHash===row.expressionHash && resolve(use.value.symbol,use.value.imported)===declared &&
              stable(use.guards ?? [])===stable(row.guards ?? [])) conditional.add(input)
        }
      }
      const target = resolve(row.value.symbol,row.value.imported)
      // Handing over a function value does not imply that it will be
      // invoked. Preserve the exact input slot even at external boundaries.
      const guard = row.value.declared && (row.sourceGuards ?? (!row.declared && row.guards))
      if (guard && !conflicts(guard).next().done) continue
      if (symbols.get(target)?.kind==='function') functionInputs.push({...siteOf(row),from,kind,target,
        ...(index!==undefined && {index}),...(callee && {callee}),
        ...((row.value.declared || declared) && {declared:true})})
    } else if (kind==='default' && row.to && index!==undefined) {
      push(parameters,slot(row.to,index),row)
    } else if (kind==='store') {
      const id = resolve(row.to,row.imported)
      if (!symbols.has(id) || !supported(id,row,'write')) continue
      // A container's entries need not share its object-property namespace.
      const registry = slot(id,row.channel)
      if (!registries.has(registry)) registries.set(registry,{all:[],keys:new Map()})
      const table = registries.get(registry)
      const item = {...row,to:id}
      table.all.push(item)
      push(table.keys,row.key,item)
    } else if (kind==='result') push(results,from,row)
  }
  if (functionInputs.length) facts.functionInputs = functionInputs.sort(bySite)
  markReturnGaps(language,results,resolve)
  const resumes = consumers.length && (deferred || inputs.some(r=>r.channel==='iterator'))
  if (!replacements.length && !operations.length && !resumes && !callbacks.length &&
      (!uses.size || !facts.uncertainties.length)) return
  const files = new Map(facts.files.map(({file,hash})=>[file,hash]))
  const locations = new Map()
  function located(s,kind) {
    // The slot may contain a path. Reading the slot is not the same as
    // reading a file at that path. Keep their identities distinct without
    // interpreting strings, touching the filesystem or claiming uniqueness.
    const id = s.id+'::'+kind
    if (!locations.has(id)) {
      ensure(!symbols.has(id) && !Object.hasOwn(facts.exports,id),'PLUGIN_CONTRACT','Conflicting resource location '+id)
      const item = {...siteOf(s),id,name:s.name+'::'+kind,kind:'resource',plugin:s.plugin,
        location:{kind,via:s.id},...(s.astDigest && {astDigest:s.astDigest})}
      locations.set(id,item)
      facts.resources.push(item)
      // The projection is output only. A later transfer must not resolve
      // an undeclared name just because an earlier row derived that ID.
    }
    return id
  }
  let invalidations,project,roles
  const signature = id=>{
    const file = id.split('#')[0]
    const sha = language.get(file)?.ir.syntax?.scopes[id] ?? symbols.get(id)?.astDigest ??
      locations.get(id)?.astDigest ?? files.get(file)
    const s = symbols.get(id)
    return [id,sha,dependency(id,file),s?.slot,...(s?.valueKind ? [s.valueKind] : []),
      ...(s?.execution ? [s.execution] : []),
      ...(invalidations?.changes.get(id) ?? [])]
  }
  let allFiles
  const cached = new Map(), negative = new WeakSet()
  function follow(value,role,operation,method,consumption,direct,alternatives,guards,callback=false) {
    const observed = !!operation, domain = operation?.resourceKind, operand=operation?.operand
    // A backwards worklist terminates on cycles and does not enumerate paths.
    // A bounded preview can never confer completeness. If traversal itself
    // overflows, any source change must invalidate a decision about the site.
    const cacheKey = stable([value,role,observed,domain,operand,method,consumption,direct,alternatives,guards,callback])
    if (cached.has(cacheKey)) return cached.get(cacheKey)
    const check = role!=='replace' ? coverage() : undefined
    const missingResults = new Map(), deferredSources = []
    const paths = (domain || operand) && pathOrigins()
    const pathInputs = roles?.inputs?.(value,operation)
    const queue = [value,...(alternatives ?? [])], receivers = new Set()
    const visited = new Set(queue.map(v=>stable(v))), targets = new Set(), origins = new Set(), steps = [], evidence = []
    // Passing a value to this helper does not make the rest of that
    // caller's dependencies reachable from every other invocation. Keep
    // the caller fingerprint, and preserve any independent origin role.
    const callersOnly = new Set()
    let truncated = false, declared = false, delayed = false, awaited = false
    // Each parameter must retain its incoming value. Conditional inputs
    // apply only on the matching hypothetical dispatch, never a static edge.
    let parameter = !!value.stable && !consumption && !alternatives
    let supplied = false, multipleReturns = false, projectedGap, iterators
    // A replacement is evidence against this transfer, not an implementation
    // to invoke. Retain even an empty result so subsequent edits to the
    // replacement also invalidate a review made while it was present.
    let blocked = false
    function overridden(guards) {
      if (!guards) return false
      let rejected = false
      for (const {owner,row} of conflicts(guards,origins)) {
        blocked = rejected = true
        parameter = false
        if (evidence.length>=4096) { truncated = true; break }
        evidence.push(['override',owner,row && identity(row)])
        if (symbols.has(owner)) origins.add(owner)
        if (!row) continue
        origins.add(row.from)
        if (steps.length<64) steps.push({...siteOf(row),kind:'replace',from:row.from,source:owner})
      }
      return rejected
    }
    if (overridden(guards)) queue.length = 0
    for (const current of queue) {
      const id = resolve(sourceId(current),current.imported)
      if (!id) continue
      // Awaiting an ordinary wrapper consumes the awaitable it returns,
      // not the wrapper itself. Carry the demand through parameters and
      // registry entries. Only an asynchronous producer consumes a layer.
      let waiting = (current.waiting ?? 0) + Number(!!current.awaited)
      const kind = pathInputs?.witnessed.has(current) ? current.resourceKind :
        observed && pathKind(domain,current.resourceKind)
      if (current.symbol) {
        // Consuming gen and consuming gen() are different. A bare
        // function passed to a consumer cannot resume its own body.
        if (consumption || waiting) {
          if (iterators?.bare.has(id)) {
            origins.add(id)
            check?.accept(current)
          }
          continue
        }
        const s = symbols.get(id)
        if (kind==='path') { origins.add(id); continue }
        if (paths && losesRoot(current.pathRelation)) { origins.add(id); continue }
        // A path can name the same file as a stored handle. Passing the
        // path supplies neither the handle itself nor its parent directory.
        if (current.pathOnly && (domain!=='file' || kind!=='file')) { origins.add(id); continue }
        if (s?.execution==='await' && role==='invoke') {
          if (!direct) { origins.add(id); delayed = true; continue }
          awaited = true
        }
        // A numeric descriptor or a known non-path value can reach a file
        // operation. Keep that evidence (including negative dependencies)
        // without assigning a file identity to the value.
        if (kind && s?.valueKind) { origins.add(id); continue }
        if (role==='invoke' ? s?.kind==='function' : ['state','resource'].includes(s?.kind) || kind && s?.kind==='value') {
          if (current.declared) declared = true
          // A handle can support both byte access and directory listing.
          // The two operations must never share an approval by accident.
          const target = kind && (kind==='directory' || s.slot?.kind!=='file') ? located(s,kind) : id
          if (target!==id) origins.add(id)
          if (targets.size>=64 && !targets.has(target)) { truncated = true; break }
          targets.add(target)
          if (paths) paths.add(target,current.pathRelation)
          if (!method || role!=='receiver' || s.operations?.some(op=>op.method===method)) check?.accept(current)
          if (role==='receiver' && method && target===id) receivers.add(target)
        }
        continue
      }
      let matches
      if (current.owner) {
        supplied = true
        matches = inputsFor(current,id)
        if (current===value && consumption && !alternatives && !waiting)
          iterators=iteratorInputs(current,matches,consumption,{registries,slot,resolve,point,calls,linkedArguments})
        check?.parameter(current,id,matches,current===value)
      } else if (current.registry) {
        const proven = supported(id,current,'read')
        const s = symbols.get(id)
        if (role==='receiver' && !waiting && !kind && proven && s?.kind==='state' &&
            (s.slot?.kind==='collection' || s.operations?.length)) {
          if (targets.size>=64 && !targets.has(id)) { truncated = true; break }
          targets.add(id)
          if (!method) check?.accept(current)
        }
        const table = proven && registries.get(slot(id,current.channel))
        if (table) matches = current.key===undefined ? table.all :
          (table.keys.get(current.key) ?? []).concat(table.keys.get(undefined) ?? [])
        if (!matches?.length && inherited && role==='invoke' && s?.kind==='type' && !current.channel &&
            !current.requiresMethod && !waiting && !consumption) {
          const parent = inherited(id,current.key)
          if (parent) matches = [parent]
        }
      } else {
        // A result of an async function is an awaitable until consumed.
        // A stored or forwarded awaitable only supplies an open path.
        const coroutine = symbols.get(id)?.execution==='await'
        if (coroutine && !waiting) {
          origins.add(id)
          if (consumption==='await') {
            if (targets.size>=64 && !targets.has(id)) { truncated = true; break }
            targets.add(id)
            check?.accept(current)
            declared = true
          }
          continue
        }
        if (coroutine) waiting--
        // For a generator the call returns an iterator, not the value of
        // a return inside its body. Follow ordinary wrapper functions
        // until we reach the specific producer of a consumed value.
        const table = consumption && registries.get(slot(id,'iterator'))
        // A generic iterator consumer can use either iterator protocol.
        // A context manager requires entry into its matching context.
        matches = !table ? results.get(id) : consumption==='any' ?
          table.all.filter(row=>row.key==='sync' || row.key==='async') : table.keys.get(consumption)
        if (domain && !table && matches?.length>1) multipleReturns=true
      }
      if (symbols.has(id)) {
        if (current.owner===id && id!==value.owner) callersOnly.add(id)
        else origins.add(id)
      }
      for (const input of pathInputs?.actuals(matches,current) ?? matches ?? []) {
        const row = pathInputs ? input.row : input
        if (row.requiresMethod && !supported(id,row,'write')) continue
        if (evidence.length>=4096) { truncated = true; break }
        const {kind,from,index,to} = row
        // A returned receiver can enter the operation through a helper's
        // formal as well as through an inline or saved result. Substitute
        // only at the exact incoming call, before computing the union.
        const selected=(role==='receiver' || callback) && row.value.result && linkedArguments.has(row) &&
          project.select(row,callback ? 'callback' : domain ? 'path' : 'receiver')
        const suppliedValue=selected?.value ?? row.value
        const value=pathInputs && input.domain ? {...suppliedValue,resourceKind:input.domain} : suppliedValue
        if (bound.has(row)) for (const origin of bound.get(row)) origins.add(origin)
        if (row.declared) declared = true
        const replaced = overridden(row.guards)
        if (replaced || overridden(row.sourceGuards)) {
          origins.add(from)
          // A replaced callee withdraws the whole tentative invocation.
          // Replacing a supplied method or its result leaves a real input
          // unexplained, even when a second source is still available.
          if (check && (!replaced || kind==='argument' && !row.declared && row.value.declared)) {
            if (kind==='argument' || kind==='default') check.missingSource(row)
            else if (kind==='result' || kind==='store')
              missingResults.set(point(row),{...siteOf(row),kind:'result',from,
                owner:kind==='result' ? from : sourceId(row.value)})
          }
          continue
        }
        if (selected?.gap) missingResults.set(point(row),selected.gap)
        if (selected?.value) {
          for (const id of selected.extra) origins.add(id)
        }
        // An unknown branch of a factory must survive a chain of wrappers.
        // It is neither a source symbol nor another use of a known sibling.
        if (value.unknown) {
          evidence.push([identity(row)])
          if (steps.length<64) steps.push({...siteOf(row),kind,from})
          if (check) missingResults.set(point(row),{...siteOf(row),kind:'result',from,owner:from})
          continue
        }
        const source = resolve(sourceId(value),value.imported)
        // A witnessed call with a missing factory input transfers no named
        // source at this exact slot. Keep that negative transfer separate
        // from other calls, including through ordinary forwarding helpers.
        const unnamed = selected?.gap && selected.value?.literal || pathInputs && value.literal && linkedArguments.has(row)
        if (unnamed) projectedGap = pathKind(projectedGap,value.resourceKind)
        // Do not treat a factory itself as its return value. A static
        // argument with no reachable source can be isolated from other
        // callers only after the complete coverage walk.
        const deferredSource=parameter && current.stable && linkedArguments.has(row) && check &&
          (value.result || value.registry)
        if (parameter && !deferredSource && (!linkedArguments.has(row) && !conditional.has(row) || !current.stable ||
            !unnamed && (!source || !value.symbol && !(value.stable && value.owner===from)))) parameter = false
        evidence.push([identity(row),source,...(selected?.stamp ? [selected.stamp] : []),
          ...(pathInputs && input.domain ? ['path-input',input.domain] : []),
          ...(conditional.has(row) ? ['conditional'] : [])])
        // Once a path is derived from a directory, forwarding it through
        // more slots cannot designate one exact file at the root.
        let next = observed && current.resourceKind && !(pathInputs && input.domain) ?
          {...value,resourceKind:pathKind(current.resourceKind,value.resourceKind)} : value
        if (paths && current.pathRelation)
          next={...next,pathRelation:composePath(current.pathRelation,value.pathRelation)}
        if (paths && losesRoot(value.pathRelation))
          missingResults.set(point(row),{...siteOf(row),kind:'path',from,owner:to ?? from})
        if (waiting) next = {...next,waiting}
        if (pathInputs && (input.domain || pathInputs.witnessed.has(current))) pathInputs.witnessed.add(next)
        const key = stable(next)
        if (consumption && row.channel==='iterator' && !waiting) {
          if (targets.size>=64 && !targets.has(source)) { truncated = true; break }
          targets.add(source)
          check?.accept(current)
          if (value.declared) declared = true
        } else if (!visited.has(key)) {
          // Drain previously discovered values even after hitting the bound.
          // Repeated registrations share a value, not a source location.
          if (queue.length>=256) truncated = true
          else { visited.add(key); queue.push(next) }
        }
        check?.edge(current,row,key)
        if (deferredSource) deferredSources.push({key,index:steps.length})
        if (kind==='argument') callersOnly.add(from)
        else origins.add(from)
        if (steps.length<64) steps.push({...siteOf(row),kind,from,...(to && {to}),
          ...(parameter && conditional.has(row) && {conditional:true}),
          ...(parameter && value.owner && {sourceIndex:value.index}),
          ...(parameter && current.index!==index && {formalIndex:current.index}),
          ...(parameter && value.resourceKind && {resourceKind:value.resourceKind}),
          ...(paths && value.pathRelation && {pathRelation:value.pathRelation}),
          ...(parameter && value.pathOnly && {pathOnly:true}),
          ...(source && {source}),...(index!==undefined && {index}),...(row.declared && {declared:true}),
          ...(kind==='store' && {selected:row.channel==='iterator' ? consumption!=='any' :
            current.key!==undefined && row.key!==undefined,
            ...(row.channel && {channel:row.channel})})})
        // Describe the argument before its producer, in the same
        // backwards order as a traversal without call-site projection.
        if (selected?.value) for (const step of selected.steps) {
          evidence.push(['projected-result',identity(step)])
          if (steps.length<64) steps.push({...step})
        }
      }
    }
    // The operation is a syntax observation even if no caller supplies an
    // identifiable resource. Keep that frontier distinct from an optional
    // hint for a call which already has its own uncertainty.
    const gaps = supplied && check ? check.finish().filter(gap=>{
      const moreSpecific=missingResults.get(point(gap))
      return gap.kind!=='source' || moreSpecific?.kind!=='path' || moreSpecific.owner!==gap.owner
    }) : []
    for (const gap of missingResults.values()) gaps.push(gap)
    const absent = !targets.size && !truncated && !observed && !delayed && !blocked
    if (absent && (!gaps.length || consumption)) {
      cached.set(cacheKey,null)
      return
    }
    for (const gap of gaps) {
      if (gap.kind==='argument' || gap.kind==='source' || gap.kind==='external') {
        callersOnly.add(gap.from)
        if (gap.owner===value.owner) origins.add(gap.owner)
        else callersOnly.add(gap.owner)
      } else {
        origins.add(gap.from)
        origins.add(gap.owner)
      }
    }
    const ids = unique(targets), providers = unique([...origins,...callersOnly])
    // The dependency graph can only visit providers included in the stored
    // evidence. An omitted provider may itself import a changed helper.
    const proof = digest([value,role,...(alternatives ? [alternatives] : []),
      ...(domain?[domain]:[]),...(operand?[operand]:[]),...(consumption?[consumption]:[]),...(awaited?['await']:[]),
      evidence,providers.map(signature),ids.map(signature),
      ...(gaps.length ? ['input-gaps',gaps.map(identity)] : []),
      truncated || providers.length>128 ? (allFiles ??= digest([...files].sort(([a],[b])=>compare(a,b)))) : null])
    const resourceKind = domain && pathKind(pathKind(domain,value.resourceKind),ids.length ? undefined : projectedGap)
    const result = {role,open:true,targets:ids,origins:providers.slice(0,128),digest:proof,steps,
      ...(resourceKind && resourceKind!=='path' && {resourceKind}),
      ...(operand && {operand}),...(paths && paths.fields()),
      ...(paths && value.pathRelation && {pathRelation:value.pathRelation}),
      ...(consumption && {consumption}),...(awaited && {consumption:'await'}),
      ...(declared && {declared:true}),
      ...(truncated ? {truncated:true} :
        evidence.length>steps.length || providers.length>128 ? {truncated:true,previewOnly:true} : {})}
    if (iterators && !result.truncated && ids.length) {
      // The same formal can be called as a function at a different site.
      // Only the consumption's argument key selects an iterator body.
      for (const step of steps) if (step.kind==='argument' && step.to===value.owner) {
        step.source=iterators.argumentsAt.get(point(step))
        if (value.index!==step.index) step.formalIndex=value.index
      }
      result.digest=digest([result.digest,'consumed-inputs',steps.map(identity)])
      parameter=true
    }
    if (parameter && !result.truncated && deferredSources.length) {
      if (deferredSources.some(s=>check.hasSource(s.key))) parameter=false
      else for (const {index} of deferredSources) delete steps[index].source
    }
    if (parameter && !result.truncated && steps.length && ids.length)
      result.parameter = {owner:value.owner,index:value.index,...(value.resourceKind && {resourceKind:value.resourceKind})}
    else for (const step of steps) {
      delete step.conditional
      delete step.sourceIndex
      delete step.formalIndex
      delete step.resourceKind
      delete step.pathOnly
    }
    // Losing the path-specific proof does not make all known invocations
    // interchangeable. Preserve this distinction even when the preview
    // ends before the first argument transfer.
    if (gaps.length) {
      result.inputGaps = gaps.slice(0,16)
      result.inputGapCount = gaps.length
    }
    if (projectedGap || gaps.some(g=>g.kind==='path') || gaps.length && ids.length ||
        (supplied || multipleReturns) && !result.parameter && (ids.length>1 || result.truncated))
      result.unboundInputs = true
    pathInputs?.finish(result,locations)
    // A registry contributes its own identity to an update through an
    // element. Only a value that actually reached the receiver can supply
    // the method contract. The registry and the element need not share it.
    const effects = []
    for (const target of unique(receivers)) for (const op of invalidations?.original.get(target) ?? symbols.get(target)?.operations ?? []) {
      if (op.method===method) effects.push({kind:op.kind,target,method})
    }
    if (effects.length) {
      result.effects = effects
      result.digest = digest([proof,effects])
    }
    if (result.unboundInputs) result.digest = digest([result.digest,'unbound-inputs'])
    if (result.parameter && !result.truncated) {
      const upstream = providers.filter(id=>!origins.has(id) && !targets.has(id))
      if (upstream.length) {
        result.argumentOrigins = upstream
        result.digest = digest([result.digest,'argument-origins',upstream])
      }
    }
    if (absent) negative.add(result)
    cached.set(cacheKey,result)
    return result
  }
  if (uses.size) {
    for (const entry of instanceInputs({indirect,uses,point,follow,resolve,symbols,facts})) {
      if (!calls.has(point(entry.site))) push(callers,entry.to,entry.site)
      for (const argument of entry.arguments) {
        push(parameters,slot(argument.to,argument.index),argument)
        conditional.add(argument)
        bound.set(argument,entry.origins)
      }
    }
    cached.clear()
  }
  if (replacements.length) {
    invalidations = invalidateMethods({rows:replacements,symbols,facts,files,language,signature,
      resolve:value=>follow(value,'replace')})
    cached.clear()
  }
  project=resultInputs({calls,parameters,results,symbols,linkedArguments,signature,resolve,point,slot,pathKind,follow,omitted})
  callbackUses(callbacks,{symbols,resolve,conflicts,signature,observe,
    read:row=>project.callback(row,value=>follow(value,'invoke',undefined,undefined,undefined,undefined,undefined,
      useGuards(row),true))})
  for (const u of facts.uncertainties) {
    if (u.evidence.flow?.callback || u.evidence.dispatchBlocked || u.evidence.dispatchGuards || u.evidence.candidateSetClosed ||
        !['call','access','resource'].includes(u.subject.kind) ||
        u.subject.effectBound==='may-escape' || u.subject.evaluation) continue
    let matches = uses.get(location(u.enclosing,u.site))
    if (matches) {
      // Chained expressions can share a line, column and final line. A
      // parser-supplied discriminator requires a matching expression.
      const sha = u.reason.expressionHash ?? (u.reason.expression && hash(u.reason.expression))
      matches = matches.filter(m=>!m.expressionHash || m.expressionHash===sha)
    }
    if (matches?.length!==1) continue
    const [{kind,value,method,direct,alternatives}] = matches
    const guards = useGuards(matches[0])
    if (u.subject.kind==='resource' && kind!=='invoke') continue
    const read = input=>follow(input,kind,undefined,method,undefined,direct,alternatives,guards)
    let flow = kind==='receiver' && value.result ? project.receiver(matches[0],read) : read(value)
    // A named property may hold a stored callback. Only if there is no
    // such binding may a linked provider's declared method supply an
    // alternative receiver effect. A spelling alone is never evidence.
    if (!flow && kind==='invoke' && method && u.subject.kind==='call') {
      const id=resolve(value.registry,value.imported)
      if (symbols.get(id)?.operations?.some(op=>op.method===method))
        flow = follow({symbol:id},'receiver',undefined,method)
    }
    // Absence is not a callback invocation. The gap still requires human
    // review and changes to the supplying call must expire any such review.
    if (negative.has(flow)) {
      u.evidence.inputGaps = flow.inputGaps
      u.evidence.inputGapCount = flow.inputGapCount
      u.evidence.inputGapDigest = flow.digest
    } else if (flow) u.evidence.flow = resultEffects(flow,matches[0],symbols)
  }
  roles = pathRoles(operations,resolve,point,signature,facts,language,{parameters,slot,linkedArguments})
  function operationFlow(row) {
    const read = value=>follow(value,'receiver',row.operation,undefined,undefined,undefined,undefined,row.sourceGuards)
    if (row.value.result && !row.operation.resourceKind) return project.receiver(row,read)
    return project.operand(row) ?? read(row.value)
  }
  for (const {row,plugin} of operations) {
    let flow=roles.evaluate(row,operationFlow)
    if (losesRoot(flow.pathRelation)) {
      const gap={...siteOf(row.operation.argumentSite ?? row),from:row.from,owner:row.from,kind:'path'}
      flow={...flow,inputGaps:[gap,...(flow.inputGaps ?? [])].slice(0,16),
        inputGapCount:1+(flow.inputGapCount ?? 0),unboundInputs:true,
        digest:digest([flow.digest,'path-withdrawn',flow.pathRelation])}
    }
    observe(row,plugin,flow)
  }
  for (const {row,plugin,flow} of invalidations?.pending ?? []) observe(row,plugin,flow)
  if (resumes) {
    const activate = activationReader(facts,calls,point,resolve,uses)
    const existing = group(facts.uncertainties.filter(u=>u.subject.kind==='call' && !u.subject.evaluation &&
      !u.evidence.candidateSetClosed && u.subject.effectBound!=='may-escape' && u.kind!=='conditional-inactive'),
    u=>location(u.enclosing,u.site))
    for (const {row,plugin} of consumers) {
      if (immediate.has(row)) continue
      let guards = useGuards(row)
      if (row.consumerProtocol) {
        const {protocol,member} = row.consumerProtocol
        guards = [...(guards ?? []),{owner:row.from,plugin,protocol,members:[member]}]
      }
      const common = follow(row.value,'invoke',undefined,undefined,row.channel==='await' ? 'await' : row.key ?? 'any',
        undefined,undefined,guards)
      if (!common) continue
      const flow = activate(row,common)
      const linked = existing.get(point(row))?.filter(u=>!row.expressionHash ||
        u.reason.expression && hash(u.reason.expression)===row.expressionHash)
      // Reuse an existing open .next() when unambiguous. A for-of
      // or spread often has no call site of its own. Only create a
      // frontier when a producer is in evidence or traversal overflowed.
      if (linked?.length===1 && !linked[0].evidence.flow) linked[0].evidence.flow = flow
      else observe(row,plugin,flow)
    }
  }
}
