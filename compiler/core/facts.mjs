import { storageProvider } from './resources.mjs'
import { ensure, group, unique, bySite, position, digest, hash, compare, siteOf, canonical, stable, isObject } from './util.mjs'
import { lineIndex, excerpt } from './snapshot.mjs'
import { bindValueFlow } from './value-flow.mjs'
import { checkContract, observedContract, returnedContract } from './access-contract.mjs'
import { reviewPaths } from './path-review.mjs'
import { bindBranches, checkBranches } from './branches.mjs'
import { guardedMembers, guardDependencies, guardSource } from './guard-inputs.mjs'
import { Site, Uncertainty, Resource, validate, LanguageIR, FrameworkIR, LinkedFacts, resumptions } from './schema.mjs'

const types = { language:LanguageIR, framework:FrameworkIR, linker:LinkedFacts }
export const collections = ['symbols','imports','reexports','calls','accesses','references','anchors','resources','operations',
  'uncertainties','parseErrors','skipped']
export const irKeys = [...collections,'providers','consumers']
export const invalid = (ok,message) => ensure(ok,'PLUGIN_CONTRACT',message)

export function issue(kind, site, summary, options = {}) {
  const { enclosing = site.from, subject, candidates = [], candidateSetClosed = false, origin, spelling, expression, code } = options
  return { kind, site:siteOf(site), enclosing,
    subject:subject ?? {kind:'call',effectBound:'may-call'},
    reason:{ code:code ?? kind.replaceAll('-','_').toUpperCase(), summary, ...(expression && {expression}) },
    evidence:{ candidates, candidateSetClosed, ...(origin && {origin}), ...(spelling && {spelling}) } }
}

export const supportsOperation = (p,c)=>p.kind==='state' &&
  (!c.operationProtocols || c.operationProtocols.includes(p.protocol)) &&
  p.operations?.some(op=>op.kind===c.kind && op.method===c.method)

// A failed or disabled link must preserve the original boundary, even when
// there is no safe edge to add. A provider is only a hint for the reviewer.
export function linkIssue(c, providers, message, kind='ambiguous-link', declarations) {
  // A method name does not establish the receiver protocol. If a required
  // provider capability is missing, preserve a call boundary. A disabled
  // linker with a matching state can still report the potential effect.
  if (c.requiresOperation && !providers.some(p=>supportsOperation(p,c))) c = {...c,kind:'call'}
  const escape = c.kind==='escape' || c.kind==='reference'
  const target = providers.length===1 && providers[0]
  const effect = {call:'may-call',read:'may-read',write:'may-write'}
  const subject = {
    kind:escape && target?.kind!=='state' ? 'symbol' : c.kind==='call' ? 'call' : c.resourceName ? 'resource' : 'access',
    effectBound:escape ? 'may-escape' : effect[c.kind] ?? 'unknown-effect',
    ...(target && {targetSymbol:target.id}), ...(c.targetFile && {targetFile:c.targetFile}),
    ...(c.resourceName && {resourceName:c.resourceName})
  }
  const candidates = [], seen = new Set()
  for (const p of providers) {
    const key = [p.file,p.line,p.column].join(':')
    if (seen.has(key)) continue
    seen.add(key)
    const s = declarations?.get(p.id)
    const located = !declarations || s?.file===p.file && s.line===p.line && s.column===p.column
    candidates.push({...siteOf(p),name:p.name ?? p.id,...(located && {symbolId:p.id})})
    if (candidates.length===16) break
  }
  const row = issue(kind,c,message,{subject,candidates,expression:c.expression})
  // An unbound named import can have the same file-wide search hints as a
  // namespace lookup. Retain the requested key to tell the two apart.
  if (!providers.length && c.targetFile && c.key) row.evidence.missingLinkKey = c.key
  if (providers.length>candidates.length) {
    row.subject.possibleTargets = [...new Set(providers.map(p=>p.id))]
    row.evidence.setDigest = digest(providers.map(p=>[p.id,p.kind,p.signature,p.database,p.library]))
  }
  return row
}

export function sourceIndex(sources) {
  const lines = new Map(), hashes = new Map()
  function check(site) {
    validate(Site,site,'site','PLUGIN_CONTRACT')
    const { file, line, column, end = line } = site
    invalid(Object.hasOwn(sources,file),'Unknown source ' + file)
    if (!lines.has(file)) lines.set(file,lineIndex(sources[file]))
    const index = lines.get(file)
    invalid(line <= end && end <= index.count, 'Invalid range ' + file + ':' + line + '-' + end)
    const { begin,stop } = index.span(line)
    invalid(column <= stop - begin + 1,'Invalid column ' + file + ':' + line + ':' + column)
    return index
  }
  function scopeHash(scope) {
    const key = [scope.file,scope.line,scope.end].join(':')
    if (!hashes.has(key)) {
      const index = check(scope)
      hashes.set(key,hash(excerpt(sources[scope.file],scope.line,scope.end ?? scope.line,index)))
    }
    return hashes.get(key)
  }
  function fileHash(file) {
    if (!hashes.has(file)) hashes.set(file,hash(sources[file]))
    return hashes.get(file)
  }
  return { check,scopeHash,fileHash,sources }
}

// A conditional delivery can enter part of a callback. Check both ends on
// the captured source before merging the plugin IR. Symbol containment is
// checked once the full set of lexical candidates has been linked.
function checkWindows(u,index) {
  invalid(u.layer==='language' && u.subject.kind==='call' && !u.evidence.candidateSetClosed &&
    ['may-call','unknown-effect'].includes(u.subject.effectBound),'Expected an open language dispatch')
  const targets = new Set()
  for (const {target,ranges} of u.evidence.dispatchWindows) {
    invalid(!targets.has(target),'Repeated dispatch target '+target)
    targets.add(target)
    checkRanges(target,ranges,index)
  }
}

function checkRanges(target,ranges,index) {
  let previous = 0
  for (const range of ranges) {
    const {file,line,column,end,endColumn} = range
    const lines = index.check(range)
    index.check({file,line:end,column:endColumn})
    const start = lines.span(line).begin+column-1, stop = lines.span(end).begin+endColumn-1
    invalid(start>=previous && start<stop,'Invalid or overlapping dispatch ranges for '+target)
    previous = stop
  }
}

// Plugin authors may omit generated identities and fingerprints. The host always
// binds the supplied evidence to the exact captured source, including for stdio.
export function normalize(plugin, raw, index, symbols, variant) {
  const { id, manifest:{ kind:layer } } = plugin
  invalid(isObject(raw),id + ': expected an IR object')
  const data = { ...raw }
  if (data.uncertainties) {
    invalid(Array.isArray(data.uncertainties),id + ': invalid uncertainties')
    data.uncertainties = data.uncertainties.map(u => {
      invalid(isObject(u) && isObject(u.reason) && isObject(u.subject) && isObject(u.evidence),id + ': incomplete uncertainty')
      index.check(u.site)
      const enclosing = u.enclosing ?? u.site.file + '#<module>'
      const scope = symbols.get(enclosing)
      invalid(scope ? scope.file === u.site.file && scope.line <= u.site.line && scope.end >= u.site.line :
        enclosing === u.site.file + '#<module>',id + ': invalid enclosing symbol ' + enclosing)
      const codeDigest = scope ? index.scopeHash(scope) : index.fileHash(u.site.file)
      const identity = digest([variant,id,enclosing,u.kind,u.reason.code]).slice(0,16)
      const row = { ...u, id:'unc_' + identity, layer, plugin:id, enclosing, codeDigest }
      // Only the selected language parser supplies syntax for this snapshot.
      // Never trust a cached framework's copy of an enclosing fingerprint.
      delete row.astDigest
      delete row.returnedCall
      delete row.dependencyDigest
      delete row.localReview
      if (row.evidence.symbolHints || row.evidence.flow || row.evidence.argumentSite) {
        row.evidence = {...row.evidence}
        delete row.evidence.symbolHints
        delete row.evidence.flow
        delete row.evidence.argumentSite
      }
      validate(Uncertainty,row,id,'PLUGIN_CONTRACT')
      invalid(!row.evidence.inputGaps && !row.evidence.inputGapCount && !row.evidence.inputGapDigest &&
        !row.evidence.implicit && !row.evidence.update,id + ': only the host can bind operation inputs')
      invalid(!row.evidence.dispatchInvalidated,id + ': only the host can withdraw a dispatch')
      if (row.evidence.dispatchBlocked) {
        const {dispatchWindows,candidates,candidateSetClosed,setDigest,candidateCount} = row.evidence
        invalid(layer==='language' && row.subject.kind==='call' &&
          ['may-call','unknown-effect'].includes(row.subject.effectBound) &&
          !dispatchWindows && !candidateSetClosed && !candidates.length && !candidateCount && !setDigest &&
          !row.subject.possibleTargets && !row.subject.targetSymbol && !row.subject.targetFile,
          id + ': a blocked dispatch requires an open language call with no delivery target')
      }
      if (row.evidence.dispatchGuards) {
        const {dispatchWindows,candidates,setDigest,candidateCount} = row.evidence
        invalid(dispatchWindows && !setDigest && !candidateCount && candidates.length===dispatchWindows.length &&
          dispatchWindows.every(w=>candidates.some(c=>c.symbolId===w.target)) &&
          !row.subject.possibleTargets && !row.subject.targetSymbol && !row.subject.targetFile,
          id + ': guarded dispatch must enumerate its exact targets')
      }
      if (row.evidence.dispatchWindows) checkWindows(row,index)
      for (const loc of [...row.evidence.candidates,row.evidence.origin,row.evidence.spelling]) if (loc) index.check(loc)
      return row
    })
  }
  if (Array.isArray(data.parseErrors)) data.parseErrors = data.parseErrors.map(e => ({...e,plugin:id}))
  validate(types[layer],data,id,'PLUGIN_CONTRACT')
  for (const c of data.consumers ?? []) if (c.operationProtocols || c.resultUsed)
    invalid(c.requiresOperation && c.method && ['read','write'].includes(c.kind) &&
      (!c.resultUsed || c.kind==='write'),id+': an operand contract needs a linked method')
  for (const kind of ['calls','references','accesses']) for (const row of data[kind] ?? [])
    invalid(!Object.hasOwn(row,'activation'),id + ': only the host can bind a consumption to its creation')
  for (const symbol of [...(data.symbols ?? []),...(data.resources ?? [])]) {
    invalid(!Object.hasOwn(symbol,'branchDigest'),id + ': only the host can seal branch evidence')
    invalid(!Object.hasOwn(symbol,'location'),id + ': only the host can derive a resource location')
    invalid(!symbol.slot || symbol.kind==='state',id + ': a member slot must be a state')
    invalid(!symbol.slot?.basis,id + ': reserved derived slot evidence')
    invalid(!symbol.valueKind || ['state','value'].includes(symbol.kind) && symbol.slot?.kind!=='file',
      id + ': invalid value classification')
    invalid(!symbol.execution || symbol.kind==='function',id + ': deferred execution requires a function')
    if (symbol.possibleAliases) {
      const peers = new Set([symbol.id,...symbol.possibleAliases])
      invalid(layer==='language' && symbol.slot?.kind==='collection' && symbol.protocol &&
        peers.size===symbol.possibleAliases.length+1 && symbol.possibleAliases.every(name=>{
          const other = symbols.get(name)
          return other?.file===symbol.file && other.protocol===symbol.protocol &&
            other.slot?.owner===symbol.slot.owner && other.slot.kind==='collection' &&
            other.possibleAliases?.length===peers.size-1 && other.possibleAliases.every(s=>peers.has(s) && s!==name)
        }),id + ': invalid receiver alias group')
    }
  }
  const checkArgument = (step,argumentSite)=>{
    if (!argumentSite) return
    index.check(argumentSite)
    invalid(argumentSite.file===step.file && argumentSite.line>=step.line &&
      (argumentSite.end ?? argumentSite.line)<=(step.end ?? step.line) &&
      (argumentSite.line>step.line || argumentSite.column>=step.column),id + ': argument outside operation')
  }
  for (const access of data.accesses ?? []) {
    checkArgument(access,access.argumentSite)
    if (access.resultUsed) {
      const contract=returnedContract(symbols.get(access.binding)?.operations,access.method)
      if (contract && access.kind==='write') access.contract=contract
      delete access.resultUsed
    }
    checkContract(access,id)
    if (access.previous) {
      invalid(access.kind==='write' && !access.argumentSite,id+': previous value requires an in-place write')
      checkArgument(access,access.previous)
    }
  }
  if (data.syntax) checkBranches(data.syntax,symbols,index,id)
  const owners = new Set(), slots = new Set()
  for (const link of data.syntax?.bases ?? []) {
    index.check(link)
    const owner = symbols.get(link.owner), base = symbols.get(link.base)
    invalid(owner?.kind==='type' && owner.file===link.file && owner.line<=link.line && link.end<=owner.end &&
      (owner.line!==link.line || owner.column<=link.column) &&
      (!link.protocol || link.slots) && !owners.has(link.owner) && link.base!==link.owner && (link.imported ?
        link.base.includes('#') && !link.base.startsWith(link.file+'#') : base?.kind==='type' && base.file===link.file),
      id + ': invalid or ambiguous base declaration')
    owners.add(link.owner)
    for (const name of link.slots ?? []) {
      const s = symbols.get(name)
      invalid(s?.slot?.provisional && s.kind==='state' && s.file===link.file && s.slot.owner===owner.name &&
        s.line>=owner.line && s.end<=owner.end && !slots.has(name),id + ': invalid derived slot')
      slots.add(name)
    }
  }
  const {members,operators,producers} = guardedMembers(data.syntax,symbols,id,index.sources)
  for (const step of data.syntax?.flow ?? []) {
    index.check(step)
    invalid(!step.resultUsed || step.method && !step.operation,id+': result use needs a method')
    const owner = symbols.get(step.from)
    invalid(step.from===step.file+'#<module>' || owner?.file===step.file && owner.kind==='function' &&
      owner.line<=step.line && owner.end>=(step.end ?? step.line),
      id + ': invalid value transfer scope')
    const indexed = step.kind==='argument' || step.kind==='default'
    if (step.value.pathOnly) {
      const target = symbols.get(step.value.symbol)
      invalid(step.kind==='argument' && !step.value.imported && step.value.declared &&
        step.value.resourceKind==='file' && target?.slot?.kind==='file' && target.file===step.file,
        id + ': a path-only argument must refer to a declared file slot')
    }
    invalid(indexed===(step.index!==undefined),id + ': invalid value transfer index')
    invalid((!step.imported || step.to) && (step.kind!=='store' && step.kind!=='default' || step.to),
      id + ': missing value transfer destination')
    const consumes = step.kind==='invoke' && (step.channel==='iterator' || step.channel==='await')
    if (step.singleReturn)
      invalid(step.kind==='result' && owner?.kind==='function' && !step.value.awaited &&
        (step.value.result || step.value.owner===owner.id && step.value.stable),
        id+': expected an ordinary return of one stable parameter or result')
    if (step.consumerProtocol) invalid(consumes && step.channel==='iterator' &&
      (!step.key || step.key==='sync' || step.key==='async'),id+': invalid consumer protocol')
    if (step.producerSite) {
      const src = step.producerSite
      index.check(src)
      const projects = step.kind==='receiver' && !step.channel && !step.memberView &&
        (!step.operation || step.operation.certainty==='open' &&
          (!step.operation.resourceKind || step.operation.argumentSite))
      const passed = step.kind==='argument' && (step.to || step.callback) && !step.declared && !step.memberView
      invalid((consumes || projects || passed) && step.value.result && !step.alternatives && src.file===step.file &&
        (!owner || owner.line<=src.line && owner.end>=src.end &&
          (owner.line!==src.line || owner.column<=src.column)),
        id + ': invalid origin of consumed result')
    }
    invalid(!step.direct || step.kind==='invoke' && step.channel!=='iterator',id + ': invalid immediate await')
    const replaces = step.kind==='replace'
    if (step.baseDepth)
      invalid(replaces && !step.operator && !step.shadow && step.value.symbol &&
        (step.value.imported || symbols.get(step.value.symbol)?.kind==='type'),
        id+': invalid ancestor replacement')
    if (step.memberView) {
      // A member view can revoke a proof across a helper. It cannot also
      // supply a function value, resource operation or ordinary argument.
      const {value:v,memberView:view} = step
      const side = view==='instance' || view==='type'
      invalid((replaces && v.owner && side ||
        step.kind==='argument' && step.to && (v.owner && view==='project' || v.protocol && side ||
          v.symbol && view!=='project' &&
          (v.imported || symbols.get(v.symbol)?.kind==='type' && symbols.get(v.symbol).file===step.file))) &&
        !step.declared && !v.declared && !v.resourceKind && !v.awaited && !step.expressionHash &&
        !step.operation && !step.guards && !step.alternatives,id+': invalid member transfer')
    }
    if (step.shadow || step.operator)
      invalid(replaces && !(step.shadow && step.operator) && step.value.symbol &&
        (step.value.imported || symbols.get(step.value.symbol)?.kind==='type'),
        id + ': expected a type-member replacement')
    if (step.preservedBy) {
      const type = symbols.get(step.value.symbol)
      invalid(step.shadow && !step.value.imported && !step.value.declared && step.from===step.file+'#<module>' &&
        type?.file===step.file && type.line===step.line && type.column===step.column && type.end===step.end &&
        operators.has(JSON.stringify([type.id,step.preservedBy,step.key])),
        id + ': expected an instance shadow at its lexical type')
    }
    invalid((!step.to || indexed || step.kind==='store') &&
      (step.kind==='store' || !step.requiresMethod && (consumes || !step.channel &&
        (step.key===undefined || replaces && typeof step.key==='string' && !!step.key.trim()))),
    id + ': invalid value transfer destination')
    if (step.channel==='await') {
      invalid(consumes && step.key===undefined && !step.value.resourceKind && !(step.direct && step.value.awaited) &&
        (step.value.result || !step.direct && (step.value.owner || step.value.registry)),
        id + ': invalid awaitable consumption')
      step.scopeDigest = owner ? index.scopeHash(owner) : index.fileHash(step.file)
    } else if (step.channel==='iterator') {
      invalid((step.key===undefined && consumes || resumptions.includes(step.key)) && !step.requiresMethod,
        id + ': invalid iterator protocol')
      if (consumes) {
        invalid(!step.value.resourceKind && (step.value.owner || step.value.result || step.value.registry),
          id + ': expected an iterator value')
        step.scopeDigest = owner ? index.scopeHash(owner) : index.fileHash(step.file)
      } else {
        const body = symbols.get(step.value.symbol)
        invalid(owner && owner.id===step.to && body?.kind==='function' && body.id!==owner.id &&
          body.file===owner.file && body.line>=owner.line && body.end<=owner.end &&
          !step.imported && !step.value.imported && !step.value.resourceKind &&
          (!body.inlineIn || body.inlineIn===owner.id),id + ': invalid deferred body')
      }
    }
    if (step.callback) {
      const {receiver,argumentSite,ranges} = step.callback
      invalid(step.kind==='argument' && !step.to && !step.memberView && !step.declared &&
        Number.isInteger(step.index) && step.expression && !step.value.resourceKind && !step.expressionHash &&
        (receiver.protocol || (receiver.imported ? receiver.symbol.includes('#') && !receiver.symbol.startsWith(step.file+'#') :
          symbols.get(receiver.symbol)?.kind==='state' && symbols.get(receiver.symbol)?.file===step.file)),
      id + ': expected a callback argument and its receiver protocol')
      checkArgument(step,argumentSite)
      if (ranges) {
        invalid(receiver.protocol && step.value.symbol && !step.value.imported && !step.alternatives,
          id + ': a callback window requires one declared function')
        checkRanges(step.value.symbol,ranges,index)
      }
      step.scopeDigest = owner ? index.scopeHash(owner) : index.fileHash(step.file)
    }
    invalid(consumes || step.callback || step.expression===undefined && !step.scopeDigest,id + ': invalid consumption site')
    // A saved method or result retains the full guard. The receiving
    // method can have an independent guard on the very same transfer.
    const source = guardSource(step), declarationGuards = producers.get(source)
    if (producers.has(source)) invalid(declarationGuards && step.sourceGuards &&
      stable(step.sourceGuards)===stable(declarationGuards) &&
      symbols.get(source)?.file===step.file,id+': incomplete producer guard')
    if (step.sourceGuards) {
      invalid((['argument','default','result','store'].includes(step.kind) && step.channel!=='iterator' ||
        declarationGuards && !step.channel && !step.operation && ['invoke','receiver'].includes(step.kind) ||
        consumes && !step.direct || step.kind==='receiver' && step.operation?.certainty==='open') &&
        !step.alternatives && !step.value.imported &&
        (declarationGuards || symbols.get(step.value.result)?.kind==='function'),id + ': invalid guarded value producer')
    }
    if (step.guards) {
      const producer = consumes && step.declared && !step.value.imported &&
        symbols.get(step.value.result)?.kind==='function'
      invalid(['invoke','argument','store'].includes(step.kind) && (!['iterator','await'].includes(step.channel) || producer) &&
        (step.declared || step.value.declared) && !step.alternatives,id + ': only declared dispatches can be guarded')
    }
    const member = step.guards && (step.kind==='store' || step.kind==='argument') &&
      step.value.declared && !step.value.imported && members.get(step.value.symbol)
    for (const list of [step.guards,!declarationGuards && step.sourceGuards]) if (list) {
      for (const guard of list) {
        const type = symbols.get(guard.owner)
        if (guard.protocol) {
          invalid(!guard.operator && !guard.imported && type?.file===step.file && type.kind==='function' &&
            (step.kind==='invoke' && step.value.symbol===guard.owner ||
              step.kind==='argument' && step.to===guard.owner ||
              member && list===step.guards && step.value.symbol===guard.owner),id + ': expected the callable protocol owner')
          continue
        }
        if (guard.operator) invalid(step.kind==='invoke' || step.kind==='argument' ||
          member && list===step.guards && !guard.imported && guard.owner===member.owner &&
            guard.members.length===1 && guard.members[0]===member.members[0],
          id + ': expected an explicit method invocation')
        invalid(guard.imported ? guard.owner.includes('#') && !guard.owner.startsWith(step.file+'#') :
          type?.file===step.file && type.kind==='type',id + ': invalid guard owner '+guard.owner)
      }
    }
    if (step.alternatives) {
      invalid(!step.operation && !step.channel && ['invoke','receiver'].includes(step.kind) &&
        step.alternatives.every(value=>!value.literal && !value.protocol && !value.invocation &&
          !value.pathOnly && digest(value)!==digest(step.value)),
        id + ': alternatives require distinct values for one open use')
    }
    for (const value of [step.value,...(step.alternatives ?? [])]) if (value.owner) {
      const source = symbols.get(value.owner)
      invalid(source?.kind==='function' && source.file===step.file,id + ': unknown parameter owner')
    }
    invalid(!step.value.literal || step.operation?.resourceKind && step.operation.certainty==='open',
      id + ': a literal is only an observation about an unnamed resource')
    invalid(!step.value.protocol || replaces || step.memberView,id + ': protocol requires a replacement')
    invalid(!step.value.invocation || step.kind==='result' && owner?.kind==='function',
      id + ': invocation result must be returned from a function')
    invalid(!step.value.unknown || step.callback || step.kind==='result' && owner?.kind==='function',
      id + ': a missing origin requires a function result or callback')
    for (const value of [step.value,...(step.alternatives ?? [])]) if (value.pathRelation)
      invalid(value.resourceKind==='directory',id+': a lexical projection requires a directory origin')
    invalid(!step.alternatives?.some(v=>v.unknown),id + ': missing result cannot supply an alternative')
    invalid(step.kind!=='replace' || !step.value.resourceKind,id + ': invalid replacement value')
    invalid(!step.method || step.kind==='receiver' && !step.operation ||
      step.kind==='invoke' && step.value.registry && step.value.channel==='property' &&
      step.value.key===step.method && !step.value.requiresMethod && !step.channel && !step.guards &&
      !step.alternatives && !step.direct,id + ': invalid receiver method')
    if (!step.operation) continue
    invalid(step.kind==='receiver',id + ': value operation requires a receiver')
    const {kind,method,certainty,argumentSite,resourceKind,previous,operand} = step.operation
    checkContract(step.operation,id)
    checkArgument(step,argumentSite)
    if (resourceKind==='path') invalid(operand?.object==='path' && argumentSite && certainty==='open',
      id+': an untyped path needs an open operand')
    if (step.operation.transfersEntry) invalid(operand?.object==='path' && operand.action==='node' &&
      ['source','destination'].includes(operand.role) && certainty==='open' && kind==='write' && argumentSite && resourceKind,
      id+': an entry transfer needs a source or destination path write')
    if (operand) invalid(!previous && (operand.object!=='file' ||
      !['entries','subtree','ancestors'].includes(operand.action)),
    id+': incompatible filesystem operation')
    if (previous) {
      invalid(kind==='write' && !resourceKind && !step.value.resourceKind && !argumentSite,
        id+': previous value requires an in-place write')
      checkArgument(step,previous)
    }
    if (certainty==='direct') {
      invalid(step.value.symbol && !step.value.imported && !resourceKind && !step.value.resourceKind,
        id + ': direct access needs a bound symbol')
      data.accesses ??= []
      data.accesses.push({...siteOf(step),from:step.from,binding:step.value.symbol,kind,method,
        ...(step.operation.contract && {contract:step.operation.contract}),
        ...(operand && {operand}),
        ...(previous && {previous:siteOf(previous)}),
        ...(argumentSite && {argumentSite})})
    } else {
      // An indirect operation may only acquire a concrete receiver after
      // linking. Save the local scope hash, never a cached target or verdict.
      step.operation.scopeDigest = owner ? index.scopeHash(owner) : index.fileHash(step.file)
    }
  }
  for (const key of irKeys) for (const row of data[key] ?? []) {
    index.check(row.site ?? row)
    if (row.proof) for (const name of ['origin','spelling']) if (row.proof[name]) index.check(row.proof[name])
  }
  return data
}

export function emptyFacts(variant) {
  return { schema:3, variant, files:[], exports:{}, ...Object.fromEntries(collections.map(key => [key,[]])) }
}

export function addFacts(facts, rows, plugin) {
  for (const key of collections) for (const item of rows[key] ?? []) {
    // Candidate enrichment happens after language parsing. Never write
    // snapshot-dependent evidence back into a cached per-file IR.
    const row = { ...item, plugin, ...(key==='uncertainties' && {evidence:structuredClone(item.evidence)}) }
    if (['calls','accesses','references'].includes(key)) row.provenance = 'static'
    facts[key].push(row)
  }
  for (const [name,target] of Object.entries(rows.exports ?? {})) {
    invalid(!Object.hasOwn(facts.exports,name),'Duplicate export ' + name)
    facts.exports[name] = target
  }
}

export function validateFacts(facts) {
  const symbols = new Map(), anchors = new Set()
  const files = new Set(facts.files.map(f => f.file))
  for (const s of facts.symbols) {
    invalid(s.id.startsWith(s.file + '#') && !symbols.has(s.id) && !s.id.endsWith('#<module>'),'Invalid or duplicate symbol ' + s.id)
    symbols.set(s.id,s)
  }
  for (const r of facts.resources) {
    invalid(!symbols.has(r.id) || symbols.get(r.id).file === r.file,'Resource identity conflict ' + r.id)
    if (!symbols.has(r.id)) symbols.set(r.id,r)
  }
  for (const s of facts.symbols) if (s.inlineIn) {
    const parent = symbols.get(s.inlineIn)
    invalid(s.kind==='function' && s.inlineIn!==s.id && (s.inlineIn===s.file+'#<module>' ||
      parent?.file===s.file && parent.kind==='function' && parent.line<=s.line && parent.end>=s.end),
    'Invalid inline scope ' + s.id)
  }
  for (const [name,target] of Object.entries(facts.exports))
    invalid(files.has(name.split('#')[0]) && symbols.has(target) && !symbols.get(target).location,
      'Unknown export ' + name + ' → ' + target)
  for (const imp of [...facts.imports,...facts.reexports]) invalid(files.has(imp.target),'Unknown import ' + imp.target)
  for (const a of facts.anchors) {
    invalid(!anchors.has(a.id),'Duplicate anchor ' + a.id)
    anchors.add(a.id)
  }
  for (const key of ['anchors','calls','accesses','references','operations']) for (const row of facts[key]) {
    const source = symbols.get(row.from)
    invalid(row.from === row.file + '#<module>' || (source?.file === row.file && source.kind === 'function'),
      'Unknown caller ' + row.from)
    if (key === 'calls' || key === 'references')
      invalid(symbols.get(row.to)?.kind === 'function','Unknown function ' + row.to)
    if (key === 'accesses')
      invalid(!symbols.get(row.binding)?.location && (['resource','state'].includes(symbols.get(row.binding)?.kind) ||
        facts.resources.some(r => r.id === row.binding)),'Unknown state ' + row.binding)
  }
  for (const u of facts.uncertainties) {
    if (u.evidence.dispatchWindows) {
      const ids = u.evidence.flow?.callback ? u.evidence.flow.targets : staticCandidates(facts,u)
      invalid(ids.length<=16,'Too many windowed dispatch targets')
      for (const {target,ranges} of u.evidence.dispatchWindows) {
        const fn = symbols.get(target)
        invalid(ids.includes(target) && fn?.kind==='function','Unknown dispatch target '+target)
        for (const r of ranges) invalid(r.file===fn.file && r.line>=fn.line && r.end<=fn.end &&
          (r.line!==fn.line || r.column>=fn.column) &&
          (!fn.endColumn || r.end!==fn.end || r.endColumn<=fn.endColumn),'Dispatch outside '+target)
      }
    }
    for (const c of u.evidence.candidates) if (c.symbolId) {
      const target = symbols.get(c.symbolId)
      invalid(target?.file === c.file && target.line === c.line && target.column === c.column,'Invalid candidate ' + c.symbolId)
    }
  }
  return symbols
}

// The same field syntax can bind a different imported store. Keep the
// resolved identity and its provider separate from the source AST hash.
// Do not invalidate unrelated decisions that predate these optional facts.
function operationEvidence(s,symbols) {
  if (s?.branchDigest) return ['branches',s.branchDigest,...(s.execution ? ['execution',s.execution] : [])]
  if (s?.location) {
    const via = symbols.get(s.location.via)
    return ['location',s.location,via?.astDigest,via?.slot]
  }
  if (s?.execution) return ['execution',s.execution]
  if (s?.operations) return ['operations',s.protocol,s.operations,s.slot,...(s.possibleAliases ?? [])]
  if (s?.slot) return ['slot',s.slot]
  return []
}

export function resourceEvidence(s,symbols) {
  const operation = operationEvidence(s,symbols)
  if (!s?.fileFields && !storageProvider(s)) return operation
  const definition = id=>[id,symbols.get(id)?.astDigest]
  const describe = id => {
    const service = symbols.get(id)
    const {key,selectors,defaults,assignments,settingsFiles,incomplete} = service?.storageConfig ?? {}
    const config = service?.storageConfig && [key,incomplete,settingsFiles,selectors.map(definition),defaults.map(d=>[d.file,d.module]),
      assignments.map(d=>[d.file,d.path,definition(d.symbol)])]
    return [id,service?.kind,service?.astDigest,service?.storageType,service?.storageBasis,definition(service?.storageClass),
      service?.storageInputs?.map(definition),service?.storageInputsIncomplete,config,
      service?.storageProviders?.map(p=>[definition(p.id),p.bases.map(definition),p.methods.map(definition)])]
  }
  return [...operation,s.fileFields?.map(({name,storage,incomplete})=>[name,describe(storage),...(incomplete ? ['open'] : [])]),
    storageProvider(s) ? describe(s.id) : undefined]
}

// Include signatures for both the candidate set and any manually supplied
// target. Moving a declaration without changing its identity is harmless.
export function evidenceDigest(u, supplemental, symbols, structural=!!u.astDigest) {
  const describe = id => {
    const s = symbols.get(id)
    return s ? [id,s.kind,s.signature,s.table,...(structural ? [s.astDigest,s.database] : []),
      ...resourceEvidence(s,symbols)] : [id,null]
  }
  // expression is an excerpt, including comments and whitespace. When
  // syntax is available its tokens are already covered by the scope digest.
  const {expression,expressionHash,...reason} = u.reason
  // Macro origin and spelling may move with the definition. Clang scopes
  // include the macro tokens and expanded cursor tree independently of line.
  const location = site => structural && u.evidence.expansionDigest ? [site?.file,u.evidence.expansionDigest] : site
  return digest([u.subject,structural ? reason : u.reason,location(u.evidence.origin),location(u.evidence.spelling),
    ...(!structural && u.evidence.argumentSite ? ['argument',u.evidence.argumentSite] : []),
    u.evidence.setDigest,u.evidence.candidateSetClosed,
    ...(u.evidence.dispatchWindows ? ['dispatch-windows',u.evidence.dispatchWindows] : []),
    ...(u.evidence.dispatchBlocked ? ['dispatch-blocked'] : []),
    ...(u.evidence.dispatchGuards ? ['dispatch-guards',u.evidence.dispatchGuards,u.evidence.dispatchInvalidated] : []),
    ...(u.evidence.missingLinkKey ? ['missing-link',u.evidence.missingLinkKey] : []),
    ...(u.evidence.update ? ['update',u.evidence.update,u.evidence.implicit] : []),
    ...(u.evidence.inputGapDigest ? ['untracked-inputs',u.evidence.inputGapDigest] : []),
    u.evidence.candidates.map(c => c.symbolId ? describe(c.symbolId) : [c.file,c.name,c.line,c.column]),
    ...(u.subject.receiverSymbol ? [describe(u.subject.receiverSymbol)] : []),
    ...(u.classReceiver ? ['class-receiver'] : []),
    ...(u.providerSymbols ?? []).map(describe),
    ...(u.storageUses ?? []).map(h=>[describe(h.from),h.method,describe(h.storage),h.incomplete]),
    ...(u.evidence.flow ? ['flow',u.evidence.flow.digest] : []),
    ...(u.evidence.symbolHints ?? []).map(h=>[h.provider,describe(h.symbolId)]),
    ...(supplemental.calls ?? []).map(c => describe(c.to)),
    ...(supplemental.accesses ?? []).map(c => describe(c.binding))])
}

export function targets(facts) {
  return new Map([...facts.symbols,...facts.resources].map(s=>[s.id,s]))
}

export function staticCandidates(view,u) {
  const ids = view.candidateSets?.[u.evidence.setDigest] ?? u.evidence.candidates.map(c=>c.symbolId)
  return [...new Set([u.subject.targetSymbol,...ids].filter(Boolean))]
}

// Search can show neighboring exports for a missing name. Only the exact
// key can supply the missing binding. A true namespace lookup stays open.
export function missingSource(u) {
  const key = u.evidence.missingLinkKey
  const {targetFile,targetSymbol,possibleTargets} = u.subject
  if (!key || !targetFile || targetSymbol || possibleTargets || u.evidence.candidateSetClosed) return
  const prefix = 'source:'+targetFile+'#'
  if (key.startsWith(prefix) && /^[^#*?\[\]\s]+$/.test(key.slice(prefix.length)))
    return key.slice('source:'.length)
}

// A search result is not necessarily a possible effect of this operation.
// A missing named link can still list neighboring declarations for review.
export function operationTargets(view,u) {
  return missingSource(u) ? [] : staticCandidates(view,u)
}

export function withinCandidates(view,u,ids) {
  if (!u.evidence.candidateSetClosed) return true
  const known = new Set(staticCandidates(view,u))
  return ids.every(id=>known.has(id))
}

export function candidateIds(view,u) {
  if (u.evidence.dispatchBlocked) return []
  return [...new Set([...staticCandidates(view,u),...(u.evidence.symbolHints ?? []).map(h=>h.symbolId),
    ...(u.evidence.flow?.targets ?? []),...(u.relatedResources ?? []),...(u.businessTargets ?? [])])]
}

// Distinguish two sites with the same reason in one unchanged scope, even
// if a new framework rule now reports only the second one. Ordinals come
// from the language IR before any framework consumes an anchor.
function syntaxLocations(ir) {
  const scopes = new Map()
  // Mutation metadata is not an expression to be adjudicated. Adding it
  // must not renumber the locations of unrelated existing decisions.
  const locations = [...ir.anchors.filter(a=>!a.mutationOnly),...(ir.consumers ?? []),...(ir.uncertainties ?? [])]
  locations.sort((a,b)=>position(a.site ?? a,b.site ?? b))
  // Add new deferred operations after the existing ordinals. They cannot
  // renumber unrelated decisions in old snapshots.
  locations.push(...(ir.syntax?.flow ?? []).filter(row=>row.operation ||
    row.kind==='invoke' && row.channel).sort(position))
  for (const row of locations) {
    const site = row.site ?? row
    const owner = row.enclosing ?? row.from ?? site.file+'#<module>'
    if (!scopes.has(owner)) scopes.set(owner,new Map())
    const sites = scopes.get(owner)
    for (const point of [site,row.memberSite,row.operation?.argumentSite,row.operation?.previous]) if (point) {
      const key = point.line+':'+point.column
      if (!sites.has(key)) sites.set(key,sites.size)
    }
  }
  return scopes
}

// The same text can identify both a private declaration and an external
// export alias. Only lexical inputs from a different file need export lookup.
export function lexicalTarget(facts,file,id) {
  return !id.startsWith(file+'#') && Object.hasOwn(facts.exports,id) ? facts.exports[id] : id
}

// Resolve one hop only, after linking. Body-sensitive review dependencies
// are deliberately separate from the export surface used to schedule parsing.
export function dependencyDigests(facts,lexical) {
  const symbols = targets(facts)
  const edges = group([...facts.calls,...facts.references,...facts.accesses],e=>e.from)
  const signatures = new Map()
  return (key,file) => {
    if (!signatures.has(key)) {
      const names = new Set(lexical(file)?.[key] ?? [])
      const linked = new Set((edges.get(key) ?? []).map(e=>e.to ?? e.binding))
      const targets = unique([...names,...linked].filter(id=>id!==key))
      const describe = (id,target)=>{
        const s = symbols.get(target)
        return [id,target,s?.kind,s?.signature,s?.astDigest,s?.table,s?.database,...resourceEvidence(s,symbols)]
      }
      signatures.set(key,targets.length ? digest(targets.flatMap(id=>{
        const target = names.has(id) ? lexicalTarget(facts,file,id) : id
        return linked.has(id) && target!==id ? [describe(id,id),describe(id,target)] : [describe(id,target)]
      })) : undefined)
    }
    return signatures.get(key)
  }
}

function bindSyntax(facts,language) {
  if (!language) return
  const syntax = file => language.get(file)?.ir.syntax
  for (const s of [...facts.symbols,...facts.resources]) {
    const sha = syntax(s.file)?.scopes[s.id]
    if (sha) s.astDigest = sha
    else delete s.astDigest
  }
  // A backend class can be textually unchanged when a method imports a
  // different helper or the helper body changes. Resolve dependencies only
  // after all ASTs are bound and before writing any provider digests.
  const stores = facts.resources.filter(r=>r.storageProviders || r.storageConfig)
  if (stores.length) {
    const direct = dependencyDigests(facts,file=>syntax(file)?.dependencies)
    const bases = stores.map(s=>{
      const config = s.storageConfig
      const files = config ? unique([...config.settingsFiles,...config.defaults.map(d=>d.file)]) : []
      const scopes = unique([...(config?.selectors ?? []),...(s.storageProviders ?? []).flatMap(p=>p.methods)])
      // A guard may itself import the switch. Its source is deliberately
      // withheld from AI excerpts, so bind its direct dependencies locally.
      return digest([files.map(name=>{
        const scope = name+'#<module>'
        return [name,syntax(name)?.scopes[scope],direct(scope,name)]
      }),
        scopes.map(id=>[id,direct(id,id.split('#')[0])])])
    })
    for (const [i,s] of stores.entries()) s.storageBasis = bases[i]
  }
  const makeDependency = ()=>dependencyDigests(facts,file=>syntax(file)?.dependencies)
  const dependency = guardDependencies(facts,language,makeDependency(),lexicalTarget)
  bindValueFlow(facts,language,dependency,(step,plugin,flow)=>{
    if (step.replacement) {
      const code = 'METHOD_REPLACED'
      const subject = {kind:'call',effectBound:'may-call',receiverSymbol:step.binding}
      const row = issue('dynamic-dispatch',step,'Replacement may change the operation of '+step.method,
        {code,subject,expression:step.expression,origin:flow.steps[0] && siteOf(flow.steps[0])})
      const id = 'unc_'+digest([facts.variant,plugin,row.enclosing,row.kind,code]).slice(0,16)
      const u = {...row,id,plugin,layer:'language',codeDigest:step.scopeDigest,evidence:{...row.evidence,flow}}
      validate(Uncertainty,u,plugin,'PLUGIN_CONTRACT')
      facts.uncertainties.push(u)
      return
    }
    if (flow.consumption || flow.callback) {
      const code = flow.callback ? 'CALLBACK_INVOCATION' : flow.consumption==='await' ? 'AWAIT_BODY' :
        flow.consumption.endsWith('enter') ? 'CONTEXT_BODY' : 'ITERATOR_BODY'
      const message = flow.callback ?
        flow.callback.protocol+'.'+flow.callback.method+' can invoke this callback' : 'Consumption can resume a deferred body'
      const row = issue('dynamic-dispatch',step,message,{code,expression:step.expression})
      const id = 'unc_'+digest([facts.variant,plugin,row.enclosing,row.kind,code]).slice(0,16)
      const u = {...row,id,plugin,layer:'language',codeDigest:step.scopeDigest,evidence:{...row.evidence,flow}}
      if (flow.callback && step.callback?.ranges) {
        invalid(!flow.truncated && flow.targets.length===1 && flow.targets[0]===step.value.symbol,
          plugin + ': a callback window requires its exact callable input')
        u.evidence.dispatchWindows=[{target:step.value.symbol,ranges:step.callback.ranges}]
      }
      validate(Uncertainty,u,plugin,'PLUGIN_CONTRACT')
      facts.uncertainties.push(u)
      return
    }
    const {kind,method,scopeDigest,expression,argumentSite,previous} = step.operation
    flow = observedContract(flow,step.operation)
    const subject = {kind:'access',effectBound:'may-'+kind,
      ...(step.value.owner && {parameter:true}),
      ...(step.value.symbol && !step.value.imported && flow.targets.length===1 && {targetSymbol:flow.targets[0]})}
    const code = 'VALUE_'+kind.toUpperCase()
    const row = issue('mutable-alias',step,'Unconfirmed '+kind+' through '+method,{subject,code,expression})
    const id = 'unc_'+digest([facts.variant,plugin,row.enclosing,row.kind,code]).slice(0,16)
    const u = {...row,id,plugin,layer:'language',codeDigest:scopeDigest,evidence:{...row.evidence,flow,
      ...(previous && {update:method}),
      ...(argumentSite && {argumentSite})}}
    validate(Uncertainty,u,plugin,'PLUGIN_CONTRACT')
    facts.uncertainties.push(u)
    // A compound update reads its left operand even if a later conversion,
    // guard or write fails. Reviewing one operation cannot close the other.
    if (previous || flow.contract?.result) {
      const code = previous ? 'UPDATE_INPUT' : 'RESULT_INPUT'
      const implicit = previous ? 'previous-value' : 'result-value'
      const input = issue('mutable-alias',{...(previous ?? step),from:step.from},
        (previous?'Read the previous value for ':'Use the result of ')+method,
        {subject:{...subject,effectBound:'may-read'},code,expression:previous?.expression ?? expression})
      const id = 'unc_'+digest([facts.variant,plugin,input.enclosing,input.kind,code]).slice(0,16)
      const read = {...input,id,plugin,layer:'language',codeDigest:scopeDigest,
        evidence:{...input.evidence,flow,update:method,implicit,...(argumentSite && {argumentSite})}}
      validate(Uncertainty,read,plugin,'PLUGIN_CONTRACT')
      facts.uncertainties.push(read)
    }
  },makeDependency)
  const locations = new Map()
  for (const u of facts.uncertainties) {
    const key = u.enclosing, tree = syntax(u.site.file)
    if (tree?.scopes[key]) {
      const {file,line,column} = u.site
      if (!locations.has(file)) locations.set(file,syntaxLocations(language.get(file).ir))
      const ordinal = locations.get(file).get(key)?.get(line+':'+column)
      // External plugins can report arbitrary physical sites. If the parser
      // supplied no matching anchor, retain exact text and position checks.
      const argument = u.evidence.argumentSite
      const arg = argument && locations.get(file).get(key)?.get(argument.line+':'+argument.column)
      u.astDigest = digest([tree.scopes[key],ordinal ?? [u.codeDigest,line,column],...(argument?[arg ?? argument]:[])])
    }
    const via = u.subject.viaModule, extra = []
    const caller = dependency(key,u.site.file)
    if (via) extra.push(syntax(via)?.scopes[via+'#<module>'])
    // A writer can replace the selected implementation without changing
    // either the calling function or its provider's class body. Likewise
    // an evaluation hook can delegate to a changed external helper.
    for (const file of [...(u.providerWrites ?? []),...(u.providerModules ?? [])]) {
      const scope = file+'#<module>'
      extra.push([file,syntax(file)?.scopes[scope],dependency(scope,file)])
    }
    if (u.subject.evaluation) for (const id of u.evaluationProviders ?? []) {
      const inputs = dependency(id,id.split('#')[0])
      if (inputs) extra.push([id,inputs])
    }
    const signature = extra.length ? digest([caller,...extra]) : caller
    if (signature) u.dependencyDigest = signature
  }
}

export function sealFacts(facts,language) {
  // The snapshot-wide binding pass enriches resource rows after the
  // per-file framework contract. Check its output before hashing it.
  bindSyntax(facts,language)
  for (const row of facts.resources) validate(Resource,row,'resource','PLUGIN_CONTRACT')
  // Resolve syntactic alternatives against the complete snapshot. These are
  // review hints only and never become edges through candidate selection.
  const exported = new Map()
  for (const [key,id] of Object.entries(facts.exports)) {
    const file = key.split('#')[0]
    if (!exported.has(file)) exported.set(file,new Set())
    exported.get(file).add(id)
  }
  const symbols = targets(facts)
  reviewPaths(facts,symbols)
  const namespaces = new Map()
  for (const u of facts.uncertainties) {
    const { possibleTargets, targetFile, targetSymbol } = u.subject
    if ((u.evidence.candidates.length || u.evidence.candidateSetClosed) && !(possibleTargets?.length>16)) continue
    const alternatives = possibleTargets ?? (targetSymbol ? [targetSymbol] : exported.get(targetFile) ?? [])
    // Bound only the preview. Scope, references and evidence drift need
    // every alternative, including names re-exported through another module.
    let set = namespaces.get(alternatives)
    if (!set) {
      const ids = [], candidates = [], seen = new Set()
      for (const target of alternatives) {
        const lexical = u.layer==='language' && (possibleTargets || targetSymbol)
        const s = symbols.get(lexical ? lexicalTarget(facts,u.site.file,target) : target)
        if (!s || !['function','state','resource'].includes(s.kind)) continue
        if (seen.has(s.id)) continue
        seen.add(s.id)
        ids.push(s.id)
        if (candidates.length<16) candidates.push({ ...siteOf(s),symbolId:s.id,name:s.name })
      }
      set = {candidates}
      if (ids.length>candidates.length) {
        set.setDigest = digest([u.evidence.setDigest,ids.map(id=>[id,symbols.get(id).signature,symbols.get(id).astDigest])])
        set.candidateCount = ids.length
        facts.candidateSets ??= {}
        facts.candidateSets[set.setDigest] = ids
      }
      if (alternatives instanceof Set) namespaces.set(alternatives,set)
    }
    Object.assign(u.evidence,set)
    if (possibleTargets?.length>16) {
      u.subject = {...u.subject}
      delete u.subject.possibleTargets
    }
  }
  validateFacts(facts)
  for (const key of collections) facts[key].sort(bySite)
  facts.files.sort((a,b) => compare(a.file,b.file))
  // Count occurrences within a scope, not line offsets. Moving a whole
  // function leaves identities intact. Editing it invalidates every decision.
  const counts = new Map()
  for (const u of facts.uncertainties) {
    const n = counts.get(u.id) ?? 0
    counts.set(u.id,n+1)
    u.id = 'unc_' + digest([u.id,n]).slice(0,16)
  }
  bindBranches(facts,language,symbols)
  return canonical(facts)
}
