import {group, hash, siteOf} from './util.mjs'

const absent = hash('u:undefined')

// Absence and an argument whose value could not be linked are different.
// Use only an exact, fixed-arity call and the language's original evidence.
export function defaultInputs({language,symbols,parameters,callers,calls,resolve,slot,point,linkedArguments}) {
  const files = new Map()
  function details(file) {
    if (!files.has(file)) {
      const {ir,plugin} = language.get(file)
      files.set(file,{plugin,actuals:group(ir.syntax?.actuals ?? [],point),
        anchors:group((ir.anchors ?? []).filter(a=>a.kind==='call-anchor'),point)})
    }
    return files.get(file)
  }
  function rows(current,id) {
    const found = parameters.get(slot(id,current.index)) ?? []
    return current.keyword ? found.concat(parameters.get(slot(id,current.keyword)) ?? []) : found
  }
  function omitted(site,id,current) {
    if (!language.has(site.file)) return false
    const {plugin,actuals,anchors} = details(site.file)
    if (plugin!==language.get(symbols.get(id)?.file)?.plugin) return false
    const key = point(site)
    if (plugin==='lang-ecmascript') {
      // The lexical reader distinguishes the global undefined value
      // from a shadowing identifier and stops at a spread.
      const values = actuals.get(key)?.filter(a=>a.index===current.index && resolve(a.to,a.imported)===id)
      return values?.length===1 && values[0].literal===absent
    }
    if (plugin!=='lang-python') return false
    const sites = anchors.get(key)
    if (sites?.length!==1 || sites[0].chain?.length!==1) return false
    const [{rootCall,args,kwargs,repeatedKeywords}] = sites[0].chain
    if (!rootCall || !args || !kwargs || repeatedKeywords || Object.hasOwn(kwargs,'**') ||
        args.some(a=>a.spread)) return false
    const name = current.keyword ?? (typeof current.index==='string' ? current.index : undefined)
    return (name===undefined || !Object.hasOwn(kwargs,name)) &&
      (typeof current.index==='string' || args.length<=current.index)
  }
  // Project a declaration onto its supplying calls only when every
  // invocation of this slot can be accounted for. A forwarded value must
  // itself have a definite source, even across another default.
  function project(current,id,values,walk) {
    const sites = callers.get(id)
    if (!current.stable || !sites?.length || (walk.budget-=sites.length)<0) return
    const key = slot(id,current.index)
    if (walk.seen.has(key)) return
    walk.seen.add(key)
    const fallback = values.filter(r=>r.kind==='default')
    const args = values.filter(r=>r.kind!=='default')
    if (fallback.length>1 || args.some(r=>!linkedArguments.has(r))) return
    const supplied = group(args,point)
    const result = []
    for (const site of sites) {
      const at = point(site)
      const linked = calls.get(at)
      if (linked?.length!==1 || linked[0]!==site) return
      const explicit = supplied.get(at)
      if (explicit?.length>1) return
      const useDefault = fallback.length && omitted(site,id,current)
      const row = useDefault ? fallback[0] : explicit?.[0]
      if (!row) return
      const {value} = row
      if (value.symbol) {
        const origin = symbols.get(resolve(value.symbol,value.imported))
        if (!origin || value.declared || origin.kind!=='function' && origin.valueKind!=='collection') return
      } else if (!useDefault && value.owner===site.from && value.stable) {
        if (!project(value,value.owner,rows(value,value.owner),walk)) return
      } else return
      if (useDefault) result.push({...row,...siteOf(site),from:site.from})
      else result.push(row)
    }
    walk.seen.delete(key)
    return result
  }
  return function inputsFor(current,id) {
    const values = rows(current,id)
    if (!values.some(r=>r.kind==='default')) return values
    const selected = project(current,id,values,{seen:new Set(),budget:64})
    if (!selected) return values
    for (const row of selected) if (row.kind==='default') linkedArguments.add(row)
    return selected
  }
}
