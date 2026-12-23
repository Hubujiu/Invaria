import { evidenceDigest, lexicalTarget, missingSource, resourceEvidence, staticCandidates } from './facts.mjs'
import { digest, group, unique } from './util.mjs'

// Compute one digest per strongly connected component. Visiting a shared
// helper once per binding would make long call chains quadratic. Iterative
// Tarjan also keeps mutually recursive and very deep programs off the JS stack.
function componentDigests(node) {
  const done = new Map()
  return start=>{
    if (done.has(start)) return done.get(start)
    const stack = [], open = [], visiting = new Map()
    let sequence = 0
    function visit(id) {
      const frame = {id,index:sequence,low:sequence++,next:0,targets:node(id).targets}
      stack.push(frame)
      open.push(id)
      visiting.set(id,frame)
    }
    visit(start)
    while (stack.length) {
      const current = stack.at(-1)
      if (current.next<current.targets.length) {
        const next = current.targets[current.next++]
        if (done.has(next)) continue
        const prior = visiting.get(next)
        if (prior) current.low = Math.min(current.low,prior.index)
        else visit(next)
        continue
      }
      stack.pop()
      const parent = stack.at(-1)
      if (parent) parent.low = Math.min(parent.low,current.low)
      if (current.low!==current.index) continue
      const ids = []
      do {
        const id = open.pop()
        visiting.delete(id)
        ids.push(id)
      } while (ids.at(-1)!==current.id)
      // Successors outside this component are already sealed. For internal
      // links keep only the destination ID. Sort to eliminate DFS root order.
      const sha = digest(ids.sort().map(id=>{
        const {local,targets} = node(id)
        return [id,local,targets.map(key=>[key,done.get(key)])]
      }))
      for (const id of ids) done.set(id,sha)
    }
    return done.get(start)
  }
}

const moduleId = file=>file+'#<module>'

// A missing *named* link may show every export of its file as a search
// aid. No other export can supply that exact key. Retain the absent ID
// (it may appear later) and a declaration even if it is not exported.
// Dynamic namespaces and actual alternative providers keep their full sets.
function namedLink(u) {
  const symbol = missingSource(u)
  if (!symbol) return u
  return {...u,subject:{...u.subject,targetSymbol:symbol},
    evidence:{...u.evidence,candidates:[],setDigest:undefined}}
}

// Follow the IDs in the static evidence, including alternatives outside the
// bounded preview. Do not follow businessTargets or any supplemental facts.
function issueInputs(u,facts) {
  const {flow,symbolHints} = u.evidence
  return [
    ...staticCandidates(facts,u),...(symbolHints ?? []).map(h=>h.symbolId),
    ...(flow?.origins ?? []),...(flow?.targets ?? []),
    u.subject.receiverSymbol,...(u.providerSymbols ?? []),...(u.evaluationProviders ?? []),
    ...[u.subject.viaModule,...(u.providerWrites ?? []),...(u.providerModules ?? [])].filter(Boolean).map(moduleId),
    ...(u.storageUses ?? []).flatMap(h=>[h.from,h.storage])
  ].filter(Boolean)
}

function resourceInputs(s) {
  const config = s.storageConfig
  return [
    s.location?.via,
    ...(s.fileFields ?? []).map(f=>f.storage),s.storageClass,...(s.storageInputs ?? []),
    ...(s.storageProviders ?? []).flatMap(p=>[p.id,...p.bases,...p.methods]),
    ...(config?.selectors ?? []),...(config?.settingsFiles ?? []).map(moduleId),
    ...(config?.defaults ?? []).map(d=>moduleId(d.file)),...(config?.assignments ?? []).map(d=>d.symbol)
  ].filter(Boolean)
}

// A review depends on the semantics of the helpers behind its explicit
// inputs. This private index is built from the original variant's L2 data,
// never from a graph supplemented by another approval. Following a reference
// or an open flow as evidence does not turn it into a call.
function index(facts,lexical,direct,hashes) {
  const symbols = new Map([...facts.symbols,...facts.resources].map(s=>[s.id,s]))
  const exported = key=>Object.hasOwn(facts.exports,key) ? facts.exports[key] : undefined
  function resolveMember(key) {
    if (exported(key)) return exported(key)
    const start = key.indexOf('#')
    if (start<0 || symbols.has(key)) return key
    // A re-export can rename the type while leaving its members unchanged.
    for (let i=key.lastIndexOf('.'); i>start; i=key.lastIndexOf('.',i-1)) {
      const owner = exported(key.slice(0,i))
      if (owner && symbols.has(owner+key.slice(i))) return owner+key.slice(i)
    }
    return key
  }
  let byFile
  // A static resource access depends on the declaration, not every sibling
  // method body. The front end must explicitly certify a separate fingerprint
  // retaining initializers, decorators, signatures and implicit hooks.
  const declarations = new Map(facts.symbols.filter(s=>s.declarationDigest).map(s=>[s.id,s]))
  const anchors = declarations.size ? group(facts.anchors.filter(a=>a.kind==='call-anchor' && a.target &&
    declarations.has(lexicalTarget(facts,a.file,a.target))),a=>a.from) : new Map()
  // Keep references to L2 rows and materialize edge metadata only for the
  // portion of the graph actually visited by a review.
  const edges = [[facts.calls,'call'],[facts.references,'reference'],[facts.accesses,'access']]
    .map(([rows,kind])=>[group(rows,e=>e.from),kind])
  const nodes = new Map(), fileInputs = new Map()
  const issues = group(facts.uncertainties,u=>u.enclosing)
  function node(key) {
    if (nodes.has(key)) return nodes.get(key)
    const shape = key.startsWith('\0')
    const id = shape ? key.slice(1) : key
    const s = symbols.get(id)
    const file = s?.file ?? id.split('#')[0]
    const module = id===file+'#<module>'
    const present = !!s || module && hashes.has(file)
    const linked = []
    for (const [rows,kind] of edges) for (const e of rows.get(id) ?? []) {
      if (e.uncertaintyId) continue
      linked.push([kind,e.to ?? e.binding,e.kind,e.method,e.context,e.plugin,e.via?.domain,e.via?.key])
    }
    const names = present ? lexical(file)?.[id] ?? [] : []
    // Linked endpoints are already resolved. Follow lexical aliases through
    // the effective export as well as any concrete declaration of that alias.
    const accessed = new Set(linked.filter(([kind,to])=>kind==='access' && declarations.has(to)).map(row=>row[1]))
    const target = name=>accessed.has(name) ? '\0'+name : name
    const targets = new Set(linked.map(row=>target(row[1])))
    for (const name of names) {
      if (symbols.has(name)) targets.add(target(name))
      const resolved = lexicalTarget(facts,file,name)
      if (resolved!==name) targets.add(target(resolved))
    }
    // A class header can depend on another declaration, a factory, a
    // constant, or an implicitly executed member. Preserve import aliases
    // and follow concrete function inputs with their full implementations.
    const declaration = declarations.get(id)
    const header = declaration?.declarationInputs?.map(name=>{
      const resolved = resolveMember(name)
      if (symbols.has(resolved)) targets.add(declarations.has(resolved) ? '\0'+resolved : resolved)
      return [name,resolved]
    })
    if (accessed.size) {
      // A concrete member can override the access operation. Keep its
      // implementation and helpers even when the resource also has a shell.
      function member(owner,name) {
        const method = symbols.get(owner+'.'+name)
        if (method?.kind==='function') targets.add(method.id)
      }
      for (const [,to,,method] of linked) if (accessed.has(to) && method) member(to,method)
      for (const a of anchors.get(id) ?? []) {
        const owner = lexicalTarget(facts,file,a.target)
        if (!accessed.has(owner)) continue
        if (a.dynamic || !Array.isArray(a.chain)) targets.add(owner)
        else for (const step of a.chain) if (step?.name) member(owner,step.name)
      }
    }
    if (s) for (const input of resourceInputs(s)) targets.add(input)
    const hints = []
    const dependencies = present ? direct(id,file) : undefined
    for (const raw of issues.get(id) ?? []) {
      const u = namedLink(raw)
      const inputs = issueInputs(u,facts)
      if (!inputs.length && !u.evidence.flow) continue
      for (const input of inputs) targets.add(input)
      if (u!==raw && exported(u.subject.targetSymbol)) targets.add(exported(u.subject.targetSymbol))
      // Avoid embedding the unspecialized one-hop digest again. Some
      // providers add inputs of their own, which still need to be sealed.
      const extra = u.dependencyDigest!==dependencies ? u.dependencyDigest : undefined
      hints.push([u.id,extra,evidenceDigest(u,{},symbols),inputs])
    }
    // Flow proofs already seal the originating module's syntax. Avoid
    // turning a mere line shift there into a semantic change. Explicit file
    // evidence keeps its byte hash in the binding as before.
    const sha = shape ? declaration?.declarationDigest : s && (s.astDigest ?? hashes.get(file))
    // When an access uses declaration identity, the graph already supplies
    // each child's implementation. Seal the alias mapping even if a
    // redirection leaves the union of reachable symbols unchanged.
    const bindings = accessed.size ? names.map(name=>[name,exported(name)]) : dependencies
    const local = digest([present,s?.kind,s?.signature,s?.table,s?.database,sha,
      bindings,linked,hints,header,...resourceEvidence(s,symbols)])
    const row = {targets:[...targets].sort(),local,active:!!(targets.size || hints.length || header?.length),dependencies}
    nodes.set(key,row)
    return row
  }
  const seal = componentDigests(node)
  return (roots,files)=>{
    const extra = []
    for (const scope of unique(roots)) {
      if (node(scope).active) extra.push([scope,seal(scope)])
    }
    // Citing the whole file includes the imports used inside its individual
    // declarations. Restrict named evidence to that symbol's own dependencies.
    for (const file of files) {
      if (!fileInputs.has(file)) {
        byFile ??= group(symbols.values(),s=>s.file)
        const active = (byFile.get(file) ?? []).filter(({id})=>node(id).dependencies || node(id).active)
        fileInputs.set(file,active.length ? digest(active.map(({id})=>[id,seal(id)])) : undefined)
      }
      if (fileInputs.get(file)) extra.push([file,fileInputs.get(file)])
    }
    return extra
  }
}

export function downstreamEvidence(...inputs) {
  let read
  return (roots,files)=>(read ??= index(...inputs))(roots,files)
}
