import {bySite,digest,siteOf,unique} from './util.mjs'
import {composePath} from './path-origin.mjs'

// A result known to be constructed from one formal can describe an
// operand at one invocation. Pull that invocation's actual back into the
// original caller. Other invocations of the factory are not its inputs.
// No step created here is executable or a decision about the operand.
export function resultInputs({calls,parameters,results,symbols,linkedArguments,signature,resolve,
  point,slot,pathKind,follow}) {
  let actuals,ordinal
  function index() {
    actuals=new Map()
    for (const entries of parameters.values()) for (const row of entries) {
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
  function select(row) {
    const at=row.producerSite ?? row.operation?.argumentSite
    if (!at || !row.value.result || row.sourceGuards || row.alternatives) return
    const owner=resolve(row.value.result,row.value.imported)
    if (!results.get(owner)?.some(r=>r.singleReturn)) return
    const anchor=row.operation?.argumentSite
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
    if (!actuals) index()
    const steps=[],providers=new Set(),seen=new Set(),stamp=[]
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
      if (parameters.get(slot(to,formal.index))?.some(r=>r.kind==='default')) return
      const inputs=actuals.get(point(call))?.filter(arg=>arg.to===to &&
        (arg.index===formal.index || formal.keyword && arg.index===formal.keyword))
      if (inputs?.length!==1) return
      const [arg]=inputs
      if (arg.guards || arg.sourceGuards || arg.declared || arg.value.awaited || arg.value.pathOnly) return
      // Reusing the same helper is safe at a different call site. Returning
      // through this exact invocation a second time is a cycle.
      const source=arg.value.result && arg.producerSite ? project(arg.value,from,arg.producerSite) : arg.value
      if (!source) return
      const id=resolve(source.symbol ?? source.owner,source.imported)
      if (!symbols.has(id) || !source.symbol && !(source.stable && source.owner===from)) return
      const resourceKind=pathKind(value.resourceKind,pathKind(formal.resourceKind,source.resourceKind))
      const pathRelation=composePath(value.pathRelation,composePath(formal.pathRelation,source.pathRelation))
      steps.push({...siteOf(call),kind:'argument',from,to,index:arg.index,source:id,viaResult:true,
        ...(source.owner && {sourceIndex:source.index}),...(resourceKind && {resourceKind}),...(pathRelation && {pathRelation})})
      stamp.push([from,to,ordinal.get(call),output,formal.index,arg.index,source,id])
      return resourceKind ? {...source,resourceKind,...(pathRelation && {pathRelation})} : source
    }
    const value=project(row.value,row.from,at)
    // Only a witnessed path construction licenses this substitution.
    // A general return of an opaque value still needs the ordinary union.
    if (!value?.resourceKind) return
    const extra=unique([...providers,row.from])
    return {value,steps,extra,stamp}
  }
  function operand(row) {
    if (!row.operation.resourceKind) return
    const match=select(row)
    if (!match) return
    if (match.gap) {
      const flow=follow(row.value,'receiver',row.operation)
      return {...flow,inputGaps:[match.gap,...(flow.inputGaps ?? [])].slice(0,16),
        inputGapCount:1+(flow.inputGapCount ?? 0),...(flow.targets.length && {unboundInputs:true}),
        digest:digest([flow.digest,'missing-producer',match.gap.owner,signature(row.from)])}
    }
    const {value,steps,extra,stamp}=match
    const flow=follow(value,'receiver',row.operation)
    const origins=unique([...flow.origins,...extra])
    if (origins.length>128 || flow.truncated || steps.length+flow.steps.length>64) return
    return {...flow,steps:[...steps,...flow.steps],origins,
      digest:digest([flow.digest,'projected-result',stamp,extra.map(signature)])}
  }
  return {operand,select}
}
