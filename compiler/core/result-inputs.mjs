import {bySite,digest,siteOf,unique} from './util.mjs'
import {composePath} from './path-origin.mjs'

// A result known to be constructed from one formal can describe an
// operand at one invocation. Pull that invocation's actual back into the
// original caller. Other invocations of the factory are not its inputs.
// No step created here is executable or a decision about the operand.
export function resultInputs({calls,parameters,results,symbols,linkedArguments,signature,resolve,
  point,slot,pathKind,follow,omitted}) {
  let actuals,ordinal,defaults
  function index() {
    actuals=new Map()
    defaults=new Map()
    for (const [keyOfSlot,entries] of parameters) for (const row of entries) {
      if (row.kind==='default') {
        defaults.set(keyOfSlot,defaults.has(keyOfSlot) ? null : row)
        continue
      }
      if (!linkedArguments.has(row)) continue
      const key=point(row)
      if (!actuals.has(key)) actuals.set(key,[])
      actuals.get(key).push(row)
    }
    // Stable through whitespace and movement of the lexical function.
    ordinal=new Map()
    const counts=new Map()
    for (const edge of [...calls.values()].flat().sort(bySite)) {
      const key=slot(edge.from,edge.to), n=counts.get(key) ?? 0
      counts.set(key,n+1)
      ordinal.set(edge,n)
    }
  }
  function select(row,mode='path') {
    const receiver=mode==='receiver', callback=mode==='callback', path=mode==='path'
    const operand=row.operation?.argumentSite ?? row.callback?.argumentSite
    // A method and its receiver can start at the same position. The method
    // itself is never proof of a producer. Only an explicit lexical origin
    // can connect an ordinary receiver to an earlier call.
    const anchor=operand ?? (receiver && row.kind==='receiver' ? row : undefined)
    const at=row.producerSite ?? operand
    if (!row.value.result || row.alternatives || !at && path) return
    const owner=resolve(row.value.result,row.value.imported)
    if (!results.get(owner)?.some(r=>r.singleReturn)) return
    if (!at) return {gap:{...siteOf(row),from:row.from,owner,kind:'result'}}
    const direct=anchor && point({...anchor,from:row.from}), selected=point({...at,from:row.from})
    const targets=calls.get(selected)
    const before=(a,b)=>a.line<b.line || a.line===b.line && a.column<b.column
    // A saved producer precedes the whole operation. An inline producer
    // must belong to this operand and cannot supersede its direct call.
    if (direct && direct!==selected && (calls.get(direct)?.some(c=>c.to===owner) ||
        !before(at,row) && (before(at,anchor) || at.end>anchor.end)) ||
        targets?.length!==1 || targets[0].to!==owner) {
      return {gap:{...siteOf(anchor ?? at),from:row.from,owner,kind:'result'}}
    }
    // A guard can withdraw a producer. It cannot witness the invocation
    // or permit a guarded result to substitute an argument from another use.
    if (row.sourceGuards) return
    if (!actuals) index()
    const steps=[],providers=new Set(),seen=new Set(),stamp=[]
    let missing
    function project(value,from,at) {
      const to=resolve(value.result,value.imported)
      const edges=calls.get(point({...at,from})), callee=symbols.get(to)
      if (value.awaited || callee?.kind!=='function' || callee.execution || edges?.length!==1 ||
          edges[0].to!==to || seen.has(edges[0]) || seen.size>=12) return
      const [call]=edges, returned=results.get(to)
      seen.add(call)
      if (returned?.length!==1) return
      const [result]=returned
      if (!result.singleReturn || result.sourceGuards || result.guards || result.value.awaited) return
      providers.add(to)
      const output=result.value
      steps.push({...siteOf(result),kind:'result',from:to,viaResult:true,
        source:output.result ? resolve(output.result,output.imported) : output.owner})
      const formal=output.result ? project(output,to,result) : output
      if (!formal?.stable || formal.owner!==to) return
      const fallback=defaults.get(slot(to,formal.index))
      let inputs=actuals.get(point(call))?.filter(arg=>arg.to===to &&
        (arg.index===formal.index || formal.keyword && arg.index===formal.keyword))
      // Omission requires the independently linked call shape. Otherwise
      // only a known input can rule out substitution of the default.
      if (fallback!==undefined) {
        if (path || !fallback) return
        if (!inputs?.length && omitted(formal,to,call)) inputs=[fallback]
        const source=inputs?.[0]?.value
        const target=source?.symbol && !source.declared && symbols.get(resolve(source.symbol,source.imported))
        if (callback ? target?.kind!=='function' : target?.valueKind!=='collection') return
      }
      if (!inputs?.length) {
        // The invocation is exact but the supplied value has no named
        // transfer (e.g. a literal or a spread). A sibling invocation's
        // named root cannot supply this argument.
        const resourceKind=pathKind(value.resourceKind,formal.resourceKind)
        if (resourceKind || !path) missing={
          gap:{...siteOf(call),from,owner:to,kind:'argument',index:formal.index},
          value:{literal:true,resourceKind},steps,extra:unique([...providers,row.from]),
          stamp:[...stamp,[from,to,ordinal.get(call),output,formal.index,'unbound']]
        }
        return
      }
      if (inputs.length!==1) return
      const [arg]=inputs
      if (arg.guards || arg.sourceGuards || arg.declared || arg.value.awaited || arg.value.pathOnly) return
      // Reusing the same helper is safe at a different call site. Returning
      // through this exact invocation a second time is a cycle.
      const inner=arg.value.result && resolve(arg.value.result,arg.value.imported)
      const nested=arg.value.result && (path || results.get(inner)?.some(r=>r.singleReturn))
      if (!path && nested && !arg.producerSite) {
        missing={gap:{...siteOf(arg),from,owner:inner,kind:'result'}}
        return
      }
      const source=nested && arg.producerSite ? project(arg.value,from,arg.producerSite) : arg.value
      if (!source) return
      // Preserve the original selector (including a Map key), or let
      // ordinary invocation flow inspect this exact factory's return.
      const lookup=!path && (source.registry ?? source.result)
      const id=resolve(source.symbol ?? source.owner ?? lookup,source.imported)
      if (!symbols.has(id) || !source.symbol && !lookup && !(source.stable && source.owner===from)) return
      const resourceKind=pathKind(value.resourceKind,pathKind(formal.resourceKind,source.resourceKind))
      const pathRelation=composePath(value.pathRelation,composePath(formal.pathRelation,source.pathRelation))
      steps.push({...siteOf(call),kind:arg.kind,from,to,index:arg.index,source:id,viaResult:true,
        ...(source.owner && {sourceIndex:source.index}),...(resourceKind && {resourceKind}),...(pathRelation && {pathRelation})})
      stamp.push([from,to,ordinal.get(call),output,formal.index,arg.index,source,id,
        ...(arg.kind==='default' ? ['default'] : [])])
      return resourceKind ? {...source,resourceKind,...(pathRelation && {pathRelation})} : source
    }
    const value=project(row.value,row.from,at)
    if (missing) return missing
    // A callback can keep the exact function or stable formal returned by
    // an identity helper. Path projections and invocation are independent.
    if (path ? !value?.resourceKind : !value || value.resourceKind) return
    const extra=unique([...providers,row.from])
    return {value,steps,extra,stamp}
  }
  function operand(row) {
    if (!row.operation.resourceKind) return
    const match=select(row)
    if (!match) return
    if (match.gap && !match.value) {
      const flow=follow(row.value,'receiver',row.operation,undefined,undefined,undefined,undefined,row.sourceGuards)
      return {...flow,inputGaps:[match.gap,...(flow.inputGaps ?? [])].slice(0,16),
        inputGapCount:1+(flow.inputGapCount ?? 0),...(flow.targets.length && {unboundInputs:true}),
        digest:digest([flow.digest,'missing-producer',match.gap.owner,signature(row.from)])}
    }
    return projected(follow(match.value,'receiver',row.operation),match)
  }
  function returned(row,read,role) {
    const receiver=role==='receiver'
    const match=select(row,receiver ? 'receiver' : 'callback')
    if (!match) return read(row.value)
    if (!match.gap) return projected(read(match.value),match,true)
    // A missing actual at a witnessed invocation cannot inherit a target.
    // If even the producing invocation was unavailable (e.g. a value
    // saved outside this lexical scope), keep only open alternatives.
    const {gap,steps=[],extra=unique([gap.from,gap.owner]),stamp}=match
    const flow=match.value ? undefined : read(row.value)
    return {...(flow || {role,open:true,targets:[],origins:extra,steps}),
      inputGaps:[gap,...(flow?.inputGaps ?? [])].slice(0,16),inputGapCount:1+(flow?.inputGapCount ?? 0),
      ...((receiver || flow?.targets.length) && {unboundInputs:true}),
      digest:digest([flow?.digest,receiver ? 'missing-receiver-producer' : 'missing-callback-producer',
        gap.kind,stamp,extra.map(signature)])}
  }
  function projected(flow,match,keepPreview=false) {
    if (!flow) return
    const {steps,extra,stamp}=match
    const origins=unique([...flow.origins,...extra])
    const overflow=origins.length>128 || flow.truncated || steps.length+flow.steps.length>64
    if (overflow && !keepPreview) return
    return {...flow,steps:[...steps,...flow.steps].slice(0,64),origins:origins.slice(0,128),
      ...(overflow && {truncated:true,unboundInputs:true}),
      ...(match.gap && {inputGaps:[match.gap],inputGapCount:1,unboundInputs:true}),
      digest:digest([flow.digest,'projected-result',stamp,extra.map(signature)])}
  }
  return {operand,select,callback:(row,read)=>returned(row,read,'invoke'),
    receiver:(row,read)=>returned(row,read,'receiver')}
}

// A lexer need not know if a returned expression competes with an
// identifiable resource. Do this once after linking imports and re-exports.
// First find wrappers of known values, then every alternative of those
// wrappers. A cycle without an origin cannot invent a return or a target.
export function markReturnGaps(language,results,resolve) {
  const sites=[]
  for (const {ir} of language.values())
    for (const row of ir.syntax?.untrackedReturns ?? []) sites.push(row)
  if (!sites.length) return
  const known=new Set(),parents=new Map(),children=new Map()
  function link(index,from,to) {
    if (!index.has(from)) index.set(from,[])
    index.get(from).push(to)
  }
  for (const [from,rows] of results) for (const {value} of rows) {
    if (value.unknown) continue
    if (!value.result) known.add(from)
    else {
      const source=resolve(value.result,value.imported)
      if (!source) continue
      link(parents,source,from)
      link(children,from,source)
    }
  }
  for (const index of [parents,children])
    for (const owner of known) for (const next of index.get(owner) ?? []) known.add(next)
  for (const site of sites) if (known.has(site.from))
    link(results,site.from,{...site,kind:'result',value:{unknown:true}})
}
