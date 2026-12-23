import {digest,ensure,unique} from './util.mjs'
import {safePart} from './snapshot.mjs'
import {issueInputs,resourceInputs} from './transitive-evidence.mjs'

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
// evidence. Include explicitly cited guards and the declarations in an
// explicitly cited whole file. Both independent readers can only choose IDs
// present in their sources, even when their replies disagree.
export function localReview(context,u,facts,symbols,destinations=[],evidence=[]) {
  const selectors=context?.local?.variants.get(facts?.variant)
  if (!selectors?.size) return
  const {flow}=u.evidence
  const sources=new Set([u.enclosing,...issueInputs(u,facts),...destinations,...evidence,
    ...(u.relatedResources ?? []),...(flow?.pathReview ?? []),flow?.callback?.receiver])
  const filesCited=new Set(evidence.filter(ref=>!symbols.has(ref)))
  if (filesCited.size) for (const id of selectors.keys())
    if (filesCited.has(symbols.get(id)?.file)) sources.add(id)
  for (const id of sources) {
    const s=symbols.get(id)
    if (s) for (const ref of resourceInputs(s)) sources.add(ref)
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
export function withReview(u,context,facts,symbols,extra={},evidence) {
  if (!context?.local?.rows.length) return u
  const targets=[...(extra.calls ?? []).map(c=>c.to),...(extra.accesses ?? []).map(a=>a.binding)]
  const review=localReview(context,u,facts,symbols,targets,evidence)
  if (!review) return u
  return {...u,localReview:{digest:review.digest,files:review.files.length,missing:review.missing.length}}
}
