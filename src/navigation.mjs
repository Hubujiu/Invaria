import { ensure } from './util.mjs'
import { moduleFor, splitSymbol } from './policy.mjs'
import { accepted } from './facts.mjs'
import { declarations, witnessPath } from './obligations.mjs'
import { sourceFor, symbolsFor, within } from './index/query.mjs'
import { evaluate } from './ops/rules.mjs'
import { project, assumptions } from './ops/graph.mjs'
import { queue } from './tasks.mjs'
import { builtin, fileNode, structure } from './architecture.mjs'

const label = s=>s.file+'#'+[...s.owner,s.name].join('.')
const page = (items,{offset=0,limit=10})=>({items:items.slice(offset,offset+limit),offset,total:items.length,
  ...(offset+limit<items.length && {nextOffset:offset+limit})})

// A symbol ID, locator or spelling may still have multiple declarations.
// Never take the first lexical hit to settle a business question.
export function resolveName({db,policy},{query,path,module,owner,implementation,signatures,...args}) {
  const entity=Object.hasOwn(policy.entities,query) && policy.entities[query]
  const input=entity ? entity.binding : query
  const [file,name,selected]=input.includes('#') ? splitSymbol(input) : [null,input]
  const rows=file ? declarations(symbolsFor(db,file),input) :
    db.prepare('SELECT file,sid,name,data FROM symbols WHERE sid=? OR name=? ORDER BY file,pos')
      .all(name.replace(/^symbol:/,''),name)
      .map(s=>({file:s.file,name:s.name,id:s.sid,...JSON.parse(s.data)}))
  const groups=Map.groupBy(rows,label)
  const hits=rows.filter(s=>(!implementation || s.bytes[1]!==null) && (!module || module===moduleFor(policy,s.file)) &&
    (!path || s.file===path || s.file.startsWith(path+'/')) && (!owner || s.owner.join('.')===owner))
  const status=!hits.length?'unknown':hits.length===1 && !hits[0].ambiguous?'unique':'ambiguous'
  const result=page(hits,args)
  result.items=result.items.map(s=>{
    const base=label(s)
    const overloaded=selected || groups.get(base).length>1 ||
      !file && name.replace(/^symbol:/,'')===s.id && declarations(symbolsFor(db,s.file),base).length>1
    const locator=overloaded && !s.ambiguous ? base+'@'+s.id : base
    const [a,b,c]=s.bytes
    const item={locator,module:moduleFor(policy,s.file),file:s.file,name:s.name,span:s.span,kind:s.kind,hasBody:b!==null,
      ...(s.ambiguous?{ambiguous:true,group:s.id}:{id:s.id})}
    if (signatures) {
      const text=Buffer.from(sourceFor(db,s.file).text).toString('utf8',a,b ?? c)
      item.signature=text.slice(0,512)
      item.truncated=text.length>512
    }
    return item
  })
  return {query,status,...(entity && {binding:input,owner:entity.owner}),...result}
}

export function route(session,args) {
  const target=resolveName(session,{query:args.entity})
  const source=args.entry && resolveName(session,{query:args.entry})
  const result={target,...(source && {source}),coverage:'open',pathTruth:'UNKNOWN',
    meaning:'Each reviewed conditional path stands alone. A request does not establish its runtime outcome.'}
  if (target.status!=='unique' || source && source.status!=='unique') {
    return {...result,...page([],args),gap:'missing-or-ambiguous-endpoint'}
  }
  const facts=new Map(accepted(session.db).map(f=>[f.id,f]))
  const hits=[...facts.values()].filter(f=>{
    const effect=f.effect ?? f.predicate
    return f.target===target.items[0].id && (!source || source.items[0].id===f.subject) &&
      ['read','write'].includes(effect) && (!args.effect || args.effect===effect) &&
      (!args.context || args.context===f.context)
  })
  const selected=page(hits,args)
  if (hits.some(f=>f.coverage==='witness')) result.pathTruth='TRUE'
  selected.items=selected.items.map(f=>{
    const edges=f.coverage==='witness' ? witnessPath(facts,f) : []
    const steps=edges.map(e=>{
      const {file,span,digest}=e.evidence[0]
      return {claim:e.id,kind:e.predicate,subject:e.subject,target:e.target,file,span,digest}
    })
    return {id:f.id,context:f.context,effect:f.effect ?? f.predicate,from:f.subject,to:f.target,
      meaning:steps.length?'conditional-request':'excluded-in-selected-body',
      assumptions:assumptions(facts,f),steps,...(f.notes && {knowledge:f.id})}
  })
  return {...result,...selected,...(!hits.length && {gap:'no-reviewed-path'})}
}

function candidates({db,policy},hit,known,add) {
  const sources=new Set([hit.file])
  for (const link of structure(db,policy).links) if (!builtin(link) && link.target===hit.file) sources.add(link.file)
  // A direct spelling at a call anchor is useful for discovery, even when
  // shadowing, aliasing or a re-export prevents a binding proof.
  for (const file of [...sources].sort()) {
    const src=sourceFor(db,file)
    const symbols=symbolsFor(db,file)
    for (const [role,...span] of src.anchors) {
      if (role!=='call') continue
      const start=src.offset(...span)
      if (!src.text.startsWith(hit.name,start) ||
        !/^\s*\(/.test(src.text.slice(start+hit.name.length)) || known.has(file+'\0'+span)) continue
      add(()=>{
        const enclosing=symbols.filter(s=>s.kind==='function' && within(span,s.span)).at(-1)
        const {digest}=src.quote(role,span)
        return {kind:'call',status:'candidate',file,span,digest,line:span[0],column:span[1],
          from:enclosing && label(enclosing),to:hit.locator}
      })
    }
  }
}

export function references(session,args) {
  const {db}=session
  const {target,offset=0,limit=10}=args
  ensure(!offset || args.view,'VIEW_REQUIRED','Pass the original --view when paging references')
  const file=!!db.prepare("SELECT 1 FROM files WHERE file=? AND issue IS NOT 'deleted'").get(target)
  const resolved=file ? null : resolveName(session,{query:target})
  const scope={target,coverage:'open',...(resolved && {resolution:resolved.status})}
  if (resolved && resolved.status!=='unique') return {...scope,...page([],args),gap:'missing-or-ambiguous-endpoint'}
  ensure(!file || !args.candidates,'INVALID_INPUT','Lexical candidates require a declaration')
  const hit=resolved?.items[0]
  const to=file?fileNode(target):'symbol:'+hit.id
  const rows=project(session,{limit:Infinity}).edges.filter(e=>e.to===to && !!e.claim===!file)
    .map(e=>({...e,status:e.claim?'reviewed':'static',line:e.span[0],column:e.span[1]}))
  const out=page(rows,args)
  if (args.candidates) {
    const known=new Set(rows.filter(r=>r.kind==='call').map(r=>r.file+'\0'+r.span))
    candidates(session,hit,known,make=>{
      if (out.total>=offset && out.total<offset+limit) out.items.push(make())
      out.total++
    })
    if (offset+limit<out.total) out.nextOffset=offset+limit
    out.candidateScope='Unverified direct spellings in the declaration file or literal importers. Aliases and indirect calls may be missing.'
  }
  return {...scope,...out}
}

export function triage(session,args) {
  const {db,policy}=session
  const check=evaluate(session)
  const issues=check.rules.filter(r=>r.truth!=='TRUE').map(r=>({
    id:r.ruleId,variant:r.variant,truth:r.truth,witnesses:r.witnesses.length,gaps:r.gaps.length,
    first:r.witnesses[0] ?? r.gaps[0]}))
  const pending=queue(db,policy,{...args,limit:Infinity,offset:0}).items.filter(t=>t.status!=='confirmed')
  const tasks=page(pending,args)
  return {gate:check.truth,issues,gaps:check.gaps,...tasks,coverage:'open',
    next:tasks.items.length?'task show ID':'Use check for current gates. Open a focused task if the question is still unknown.'}
}
