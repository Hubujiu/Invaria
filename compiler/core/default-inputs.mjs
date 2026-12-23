import {group, siteOf} from './util.mjs'

// Omission is a lexical fact. An argument with no known value still
// occupies its slot. The host only matches an independently linked call.
export function defaultInputs({language,symbols,parameters,callers,calls,resolve,slot,point,linkedArguments}) {
  const files = new Map()
  function rows(current,id) {
    const found = parameters.get(slot(id,current.index)) ?? []
    return current.keyword ? found.concat(parameters.get(slot(id,current.keyword)) ?? []) : found
  }
  function shapeAt(site,id) {
    const linked = calls.get(point(site))
    if (linked?.length!==1 || linked[0]!==site || site.to!==id) return
    if (!files.has(site.file))
      files.set(site.file,group(language.get(site.file)?.ir.syntax?.callShapes ?? [],point))
    const shapes = files.get(site.file).get(point(site))
    if (shapes?.length!==1) return
    const [shape] = shapes
    if (shape.file===site.file && resolve(shape.to,shape.imported)===id) return shape
  }
  // A name can address a positional formal only when the declaration
  // explicitly permits it. A positional-only name may appear in **kwargs.
  function suppliedIndex({index,keyword},shape) {
    const name = typeof index==='string' ? index : keyword
    const positional = typeof index==='number' && index<shape.positional
    if (name && shape.keywords?.includes(name)) return positional ? undefined : name
    return positional && !shape.absent?.includes(index) ? index : null
  }
  function omitted(current,id,site) {
    const shape = current.stable && shapeAt(site,id)
    return shape && suppliedIndex(current,shape)===null
  }
  function known(value) {
    const source = value.symbol && symbols.get(resolve(value.symbol,value.imported))
    return source && !value.declared && (source.kind==='function' || source.valueKind==='collection')
  }
  // A forwarded value can exclude a default only if all its own inputs
  // have known sources. At the outermost slot an independently proven
  // omission still belongs to that caller when another caller stays open.
  function project(current,id,values,walk) {
    const sites = callers.get(id)
    if (!current.stable || !sites?.length || (walk.budget-=sites.length)<0) return
    const key = slot(id,current.index)
    if (walk.seen.has(key)) return
    const root = !walk.seen.size
    walk.seen.add(key)
    const fallback = values.filter(r=>r.kind==='default')
    const args = values.filter(r=>r.kind!=='default')
    if (fallback.length>1 || args.some(r=>!linkedArguments.has(r))) return
    const supplied = group(args,point)
    const result = []
    let projected = false, complete = true
    for (const site of sites) {
      const at = point(site)
      const shape = shapeAt(site,id)
      if (!shape) return
      const index = suppliedIndex(current,shape)
      const explicit = supplied.get(at)
      if (index===undefined || explicit?.length>1) return
      supplied.delete(at)
      const row = explicit?.[0]
      if (index===null) {
        if (!fallback.length || !known(fallback[0].value)) return
        // A named constant can itself denote an absent value. Never
        // discard a conflicting callback or a forwarded parameter.
        if (row) {
          const {value} = row
          const source = value.symbol && symbols.get(resolve(value.symbol,value.imported))
          if (!shape.absent?.includes(row.index) || source?.kind!=='value' || source.valueKind) return
        }
        result.push({...fallback[0],...siteOf(site),from:site.from})
        projected = true
      } else {
        if (row && row.index!==index) return
        if (row) result.push(row)
        const value = row?.value
        if (value && (known(value) || value.stable && value.owner===site.from &&
            project(value,value.owner,rows(value,value.owner),walk))) continue
        if (!root) return
        complete = false
      }
    }
    walk.seen.delete(key)
    if (!supplied.size && (complete || projected)) return result
  }
  function inputsFor(current,id) {
    const values = rows(current,id)
    if (!values.some(r=>r.kind==='default')) return values
    const selected = project(current,id,values,{seen:new Set(),budget:64})
    if (!selected) return values
    for (const row of selected) if (row.kind==='default') linkedArguments.add(row)
    return selected
  }
  return {inputsFor,omitted}
}
