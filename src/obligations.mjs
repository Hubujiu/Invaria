import { ensure, hash } from './util.mjs'
import { moduleFor, reviewFor, splitSymbol } from './policy.mjs'
import { sourceFor, symbolsFor, within } from './index/query.mjs'

const phases = {
  call:'invocation', inject:'selection', route:'registration', read:'request', write:'request',
  flow:'transfer', mapsTo:'mapping', 'no-effect':'body', summary:'composition'
}
const roles = {
  call:['call','new'], inject:['call','new','assignment','member','decorator'],
  route:['call','assignment','decorator','new'], read:['call','member','new'],
  write:['call','assignment','delete','new'], flow:['assignment','call','arguments','member','new'],
  mapsTo:['assignment','member','call','decorator'], 'no-effect':[], summary:[]
}

// Only share immutable syntax within a single pass over one database view.
// Limit retained files even when a policy names thousands of declarations.
export function evidenceReader(db) {
  function cached(load) {
    const cache = new Map()
    return file=>{
      if (!cache.has(file)) {
        if (cache.size===4) cache.delete(cache.keys().next().value)
        cache.set(file,load(db,file))
      }
      return cache.get(file)
    }
  }
  return {symbols:cached(symbolsFor),source:cached(sourceFor)}
}

// A qualifier is valid only within an actual set of same-name declarations.
// Removing an overload cannot silently turn its old address into another one.
export function declarations(symbols,ref) {
  const [,name,id] = splitSymbol(ref)
  const group = symbols.filter(s=>[...s.owner,s.name].join('.')===name)
  return id ? group.filter(s=>group.length>1 && s.id===id) : group
}

export function locate(db,ref,read=evidenceReader(db)) {
  const hits = declarations(read.symbols(splitSymbol(ref)[0]),ref)
  if (hits.length===1 && !hits[0].ambiguous) return hits[0]
}

export function keysFor(symbols) {
  return ['policy','profile','config','unknown-syntax',...symbols.flatMap(s=>[
    'file:'+s.file,'name:'+s.name,'resolution:'+s.file,'signature:'+s.id,'body:'+s.id
  ])]
}

// The question is a hypothesis. Resolution only locates declarations. No
// vocabulary, framework name or import pattern is used as a semantic answer.
export function obligation(db,policy,q,origin='policy',read=evidenceReader(db)) {
  const refs = [q.from,q.to,...q.via ?? []]
  const hits = refs.map(ref=>locate(db,ref,read))
  const [subject,target,...via] = hits
  const missing = refs.filter((_,i)=>!hits[i])
  const [file,name] = splitSymbol(q.from)
  // A declared lookup depends on changes to the set (including empty lookups)
  // and to the implementation of each candidate used to make the choice.
  const candidates = db.prepare('SELECT file,sid AS id,name FROM symbols WHERE name=?')
  const found = (q.lookup ?? []).flatMap(n=>candidates.all(n))
  const deps = [...new Set([...keysFor([...hits.filter(Boolean),...found]),...refs.map(r=>'file:'+splitSymbol(r)[0]),
    ...(q.lookup ?? []).map(n=>'name:'+n),...(q.watch ?? []).map(p=>'file:'+p)])].sort()
  const changed = db.prepare('SELECT g FROM changes WHERE key=?')
  const revisions = deps.map(k=>changed.get(k)?.g ?? 0)
  const id = 'q_'+hash(JSON.stringify([q,origin,hits.map(s=>s && [s.id,s.syntax]),revisions]),'base64url')
  const review = reviewFor(policy,{schema:2,predicate:q.predicate})
  const task = {id,key:q.id,origin,file,name,module:moduleFor(policy,file),
    predicate:q.predicate,phase:phases[q.predicate],context:q.context,variant:'default',
    ...(q.effect && {effect:q.effect}),subject:subject?.id,target:target?.id,
    risk:review.role==='maintainer' ? 'protected':'ordinary',review,missing}
  let sites,src
  function alternatives() {
    if (sites) return sites
    if (missing.length) return []
    src = read.source(file)
    const nested = read.symbols(file).filter(s=>s.kind==='function' && s.id!==subject.id && within(s.span,subject.span))
    sites = src.anchors.filter(([kind,...span])=>roles[q.predicate].includes(kind) &&
      within(span,subject.span) && !nested.some(s=>within(span,s.span)))
    return sites
  }
  function proof(site) {
    ensure(!missing.length,'UNRESOLVED_BINDING','Missing or ambiguous declaration: '+missing.join(', '))
    const selected = alternatives()[site-1]
    const whole = site===0 && ['no-effect','summary','mapsTo'].includes(q.predicate)
    ensure(whole || selected,'INVALID_EVIDENCE','Select a site returned by task show')
    const citations = whole ? [] : [src.quote(selected[0],selected.slice(1))]
    citations.push(src.quote('subject',subject.span))
    for (const hop of via) citations.push(read.source(hop.file).quote('support',hop.span))
    const bindings = new Set([target,...via].map(s=>s.file))
    for (const row of db.prepare('SELECT target,data FROM links WHERE file=? AND gap IS NULL ORDER BY pos').iterate(file)) {
      if (bindings.has(row.target)) citations.push(src.quote('import',JSON.parse(row.data).span))
    }
    citations.push(read.source(target.file).quote('target',target.span))
    ensure(citations.length<=256,'CONTEXT_LIMIT','Split this question into smaller obligations')
    return citations
  }
  function gaps() {
    const check = db.prepare("SELECT issue,source IS NOT NULL AS readable FROM files WHERE file=?")
    const controls = (q.watch ?? []).filter(file=>!check.get(file)?.readable).map(file=>'unavailable:'+file)
    if (q.lookup?.length) controls.push('external-lookup')
    return [...controls,...missing.map(ref=>'unresolved:'+ref),...q.gaps ?? [],
      ...policy.requiredVariants.filter(v=>v!=='default').map(v=>'missing-variant:'+v),
      ...(origin!=='policy' ? ['untrusted-scope']:[]),
      ...(q.predicate==='no-effect' && !subject?.literalBody ? ['body-not-bounded']:[])]
  }
  function page(offset,limit) {
    const all = alternatives()
    const items = all.slice(offset,offset+limit).map(([role,...span],i)=>{
      const {source,digest} = src.quote(role,span,true)
      return {site:offset+i+1,role,span,digest,preview:source.slice(0,160),truncated:source.length>160}
    })
    return {sites:items,total:all.length,...(offset+limit<all.length && {nextOffset:offset+limit})}
  }
  return {task,q,proof,dependencies:()=>deps,gaps,page}
}

export function template(row,{site=0,extent='witness',requires=[],condition='',reason='',unknowns=[],notes}) {
  const {task,proof} = row
  return {schema:2,task:task.id,variant:'default',predicate:task.predicate,subject:task.subject,
    target:task.target,context:task.context,site,extent,requires,condition,reason,unknowns,...(notes && {notes}),evidence:proof(site)}
}

export function semanticDetail(row,{site,offset=0,limit=10,extent,requires}) {
  const {q,task} = row
  const ready = !task.missing.length && (site!==undefined || ['no-effect','summary','mapsTo'].includes(task.predicate))
  return {task,question:q.question,from:q.from,to:q.to,via:q.via ?? [],coverage:'open',gaps:row.gaps(),
    dependencies:row.dependencies(),...row.page(offset,limit),
    ...(ready && {template:template(row,{site,extent,requires})})}
}

// Flatten the actual reviewed path for both validation and projection.
// Checking just the endpoints of an inner summary can hide recursion.
export function witnessPath(current,fact) {
  const edges = [], visited = new Set()
  while (fact?.predicate==='summary' && fact.extent==='witness') {
    ensure(!visited.has(fact),'INVALID_PATH','Recursive dependency')
    visited.add(fact)
    edges.push(...fact.requires.slice(0,-1).map(id=>current.get(id)))
    fact=current.get(fact.requires.at(-1))
  }
  edges.push(fact)
  ensure(edges.every(Boolean),'INVALID_DEPENDENCY','Inactive proof dependency')
  return edges
}

// A dependency must already be active in the same trust domain. Inserting a
// new node can only point backwards, so a self-supporting cycle cannot start.
export function validateExtent(row,item,current) {
  const {q,task} = row
  const {extent,requires,unknowns} = item
  const deps = requires.map(id=>current.get(id))
  const summary = q.predicate==='summary'
  ensure(new Set(requires).size===requires.length && deps.every(f=>f && f.context===q.context &&
    f.variant===task.variant),'INVALID_DEPENDENCY','Need distinct active facts in the same context and variant')
  if (extent==='partial') {
    ensure(unknowns.length>0,'COVERAGE_OPEN','List the unresolved paths')
    return
  }
  if (extent==='closed') {
    const gaps = [...row.gaps(),...unknowns]
    if (q.predicate==='no-effect') {
      if (deps.length || q.via?.length) gaps.push('external-assumption')
    } else if (summary) {
      const [atom] = deps
      if (deps.length!==1 || atom.predicate!=='no-effect' || atom.coverage!=='closed' ||
          atom.subject!==task.subject || atom.target!==task.target || atom.effect!==q.effect) gaps.push('missing-exact-exclusion')
    } else gaps.push('witness-only')
    ensure(!gaps.length,'COVERAGE_OPEN','Incomplete scope: '+gaps.join(', '))
    return
  }
  ensure(q.predicate!=='no-effect','COVERAGE_OPEN','An exclusion requires closed scope')
  ensure(!deps.some(f=>f.coverage==='closed'),'INVALID_DEPENDENCY','An exclusion cannot establish a positive effect')
  if (!summary) return
  const last = deps.at(-1)
  ensure(deps.length>=2 && last.coverage==='witness' &&
    (last.predicate===q.effect || last.predicate==='summary' && last.effect===q.effect) &&
    deps.slice(0,-1).every(f=>f.predicate==='call') && last.target===task.target,
  'INVALID_PATH','Expected ordered calls followed by a matching conditional effect')
  let here=task.subject
  const seen = new Set([here])
  for (const edge of witnessPath(current,item)) {
    ensure(edge.subject===here && !seen.has(edge.target),'INVALID_PATH','Disconnected or recursive path')
    seen.add(edge.target)
    here=edge.target
  }
}
