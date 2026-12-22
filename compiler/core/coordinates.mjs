import { siteOf } from './util.mjs'
import { invalid } from './facts.mjs'

// Plugins always run on physical sites. For built-ins and pure anchor rules, cache a
// template keyed by logical input positions. Equal input coordinates share a
// slot, so coalescing two candidates also changes the key. A cache miss (and
// --full) never needs to materialize its answer through the template.
export function coordinates() {
  const sites = [], slots = new Map(), ids = [], anchors = new Map()
  const position = row => [row.file,row.line,row.column,row.end ?? row.line].join('\0')
  function register(row) {
    const key = position(row)
    if (!slots.has(key)) {
      slots.set(key,sites.length)
      sites.push({location:siteOf(row),expressions:[]})
    }
    return slots.get(key)
  }
  function input(row,anchor=false) {
    const {line,column,end,doc,expression,memberSite,...shape} = row
    shape.slot = register(row)
    if (anchor) {
      shape.id = ids.length
      anchors.set(row.id,ids.length)
      ids.push(row.id)
    }
    if (memberSite) shape.memberSite = register(memberSite)
    if (expression) shape.expression = sites[shape.slot].expressions.push(expression)-1
    return shape
  }
  function pack(row) {
    const {line,column,end,...shape} = row
    const slot = slots.get(position(row))
    invalid(slot!==undefined,'Unknown output site')
    return {...shape,slot}
  }
  function unpack({slot,...row}) {
    const source = sites[slot]
    invalid(source?.location.file===row.file,'Unknown relative site')
    return {...row,...source.location}
  }
  function convert(data,encode) {
    const result = {...data}, map = encode ? pack : unpack
    if (data.consumedAnchorIds)
      result.consumedAnchorIds = data.consumedAnchorIds.map(key=>encode ? anchors.get(key) : ids[key])
    for (const k of ['operations','resources','providers','consumers','calls','references','accesses'])
      if (data[k]) result[k] = data[k].map(map)
    if (data.uncertainties) result.uncertainties = data.uncertainties.map(u=>{
      const {site,reason,evidence} = u
      const location = map(site)
      const next = {...reason}
      if (reason.expression!==undefined) {
        const list = sites[encode ? location.slot : site.slot].expressions
        next.expression = encode ? list.indexOf(reason.expression) : list[reason.expression]
        invalid(next.expression!==-1 && next.expression!==undefined,'Unknown source excerpt')
      }
      return {...u,site:location,reason:next,evidence:{...evidence,candidates:evidence.candidates.map(map)}}
    })
    return result
  }
  return {anchor:row=>input(row,true),site:row=>input(row),
    template:data=>convert(data,true),materialize:data=>convert(data,false)}
}
