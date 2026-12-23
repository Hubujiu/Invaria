import {digest,ensure,unique} from './util.mjs'
import {safePart} from './snapshot.mjs'
import {staticCandidates} from './facts.mjs'

// These declarations operate on the existing source snapshot. They never
// open a path, select a plugin, create a graph edge or grant ownership.
export function reviewFiles(rows=[]) {
  const variants=new Map(), excluded=new Set()
  let count=0
  for (const {symbol,files,variant='default'} of rows) {
    count+=files.length
    ensure(count<=512 && /^[^#]+#[^#]+$/.test(symbol),'INVALID_BINDINGS','Invalid or excessive local review inputs')
    if (!variants.has(variant)) variants.set(variant,new Map())
    const selectors=variants.get(variant)
    ensure(!selectors.has(symbol),'INVALID_BINDINGS','Duplicate review selector '+variant+' '+symbol)
    for (const path of files) {
      ensure(path.split('/').every(name=>name.trim()===name && safePart(name.replaceAll(' ','_'))),
        'INVALID_BINDINGS','Review inputs must be exact source paths')
      excluded.add(path)
    }
    selectors.set(symbol,unique(files))
  }
  return {rows,variants,excluded}
}

export function reviewInventory(context,builds) {
  const {rows}=context.local
  if (!rows.length) return
  const known=new Map(builds.map(({facts})=>[facts.variant,new Set([
    ...facts.symbols.map(s=>s.id),...facts.resources.map(s=>s.id),...facts.uncertainties.map(u=>u.enclosing)
  ])]))
  return rows.map(({symbol,files,variant='default'})=>({variant,symbol,files,
    known:known.get(variant)?.has(symbol) ?? false,missing:files.filter(path=>!context.hashes.has(path))}))
}

// Match exact declarations, including the logical resources already in the
// evidence. The binding's reviewer can introduce an additional target. Such
// a target needs its own local inputs even when neither reader predicted it.
export function localReview(context,u,facts,symbols,destinations=[]) {
  const selectors=context?.local?.variants.get(facts?.variant)
  if (!selectors?.size) return
  const {flow}=u.evidence
  const sources=new Set([u.enclosing,...staticCandidates(facts,u),...destinations,
    ...(flow?.targets ?? []),...(flow?.origins ?? []),...(flow?.pathReview ?? []),flow?.callback?.receiver,
    ...(u.storageUses ?? []).map(s=>s.storage),...(u.providerSymbols ?? []),...(u.evaluationProviders ?? [])])
  for (const id of sources) {
    const s=symbols.get(id)
    if (s?.location) sources.add(s.location.via)
    if (s?.storageClass) sources.add(s.storageClass)
    for (const x of s?.fileFields ?? []) if (x.storage) sources.add(x.storage)
  }
  const selected=unique([...sources].filter(id=>selectors.has(id)))
  if (!selected.length) return
  const files=unique(selected.flatMap(id=>selectors.get(id)))
  const missing=files.filter(path=>!context.hashes.has(path))
  return {symbols:selected,files,missing,digest:digest([facts.variant,
    selected.map(id=>[id,selectors.get(id)]),files.map(path=>[path,context.hashes.get(path) ?? null])])}
}

// The model only carries a bounded summary. Inspection of the selectors
// belongs to the local preview, never to the prompts or the static facts.
export function withReview(u,context,facts,symbols,extra={}) {
  if (!context?.local?.rows.length) return u
  const targets=[...(extra.calls ?? []).map(c=>c.to),...(extra.accesses ?? []).map(a=>a.binding)]
  const review=localReview(context,u,facts,symbols,targets)
  if (!review) return u
  return {...u,localReview:{digest:review.digest,files:review.files.length,missing:review.missing.length}}
}
