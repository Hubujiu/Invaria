import fs from 'node:fs'
import path from 'node:path'
import { issue, invalid } from '../core/facts.mjs'
import { digest, siteOf } from '../core/util.mjs'
import { python } from './builtin/python.mjs'

function matches(match,a,shape,locations) {
  if (match.kind!==a.kind || match.module && match.module!==shape.module ||
      match.root && match.root!==shape.root || match.name && match.name!==a.name ||
      match.annotation && !a.annotations?.includes(match.annotation)) return false
  if (match.query && !locations.get(match.query)?.has(a.line+':'+a.column)) return false
  if (match.method && shape.chain?.at(-1)?.name!==match.method) return false
  if (match.chain && (match.chain.length!==shape.chain?.length ||
      !match.chain.every((name,i)=>shape.chain[i].name===name))) return false
  return true
}

function resourceName(expr,a,shape) {
  if (expr==='$name') return a.name
  if (expr==='$method') return shape.chain?.at(-1)?.name
  if (!expr.startsWith('$')) return expr
  const [,segment,arg] = /^\$(?:(\d+)\.)?arg(\d+)$/.exec(expr)
  const binding = shape.chain?.at(segment===undefined ? -1 : Number(segment))?.args?.[Number(arg)]
  if (binding?.kind==='literal' && typeof binding.value==='string') return binding.value
}

// A pack is data, installed explicitly. A query can only narrow the existing
// set of language anchors. It cannot create positions or bypass lexical binding.
export function patternPack(source,manifest,revision) {
  invalid(manifest.kind==='framework' && manifest.languages?.length && !manifest.runtime &&
    !manifest.entry && !manifest.virtualStubs,'Invalid declarative framework manifest')
  const queries = Object.create(null)
  for (const {match,emit} of manifest.rules) {
    if (emit.kind!=='uncertainty') {
      invalid(emit.name && emit.domain,'Resource and operation rules require a name and domain')
      if (emit.kind==='resource') invalid(match.kind==='decl-anchor','A resource requires a declaration')
    }
    if (match.query) {
      const name = match.query
      invalid(manifest.languages.length===1 && /^[\w.-]+\.scm$/.test(name),'Expected one grammar and a sibling .scm file')
      const file = path.join(path.dirname(source),name)
      const stat = fs.lstatSync(file)
      invalid(stat.isFile() && stat.size<=65536,'Expected a regular query file up to 64 KiB')
      const text = fs.readFileSync(file,'utf8')
      invalid(!/#[\w-]+[?!]/.test(text.replace(/#(?:not-)?(?:eq|match|any-of)\?/g,'')),'Unsupported predicate')
      queries[name] = text
    }
  }
  const hasQueries = !!Object.keys(queries).length
  const query = async source=>{
    if (!hasQueries) return new Map()
    const {matches} = await python('queries',{queries,source},manifest.languages[0].slice(5))
    return new Map(Object.entries(matches).map(([k,values])=>[k,new Set(values)]))
  }
  return {fingerprint:digest([revision,manifest,queries]),sourceInput:hasQueries,
    async call(method,input) {
      if (method==='probe') { await query(); return {ok:true,checked:'rules'} }
      invalid(method==='lift','Unsupported rule pack method')
      const locations = await query(input.source)
      const result = {consumedAnchorIds:[],resources:[],operations:[],providers:[],consumers:[],uncertainties:[]}
      for (const a of input.anchors) {
        const shape = a.value ?? a
        const rule = manifest.rules.find(r=>matches(r.match,a,shape,locations))
        if (!rule) continue
        result.consumedAnchorIds.push(a.id)
        const {kind,name,domain,message,issueKind} = rule.emit
        const subject = kind==='uncertainty' ? undefined : {kind:'resource',effectBound:kind==='read'?'may-read':kind==='write'?'may-write':'unknown-effect'}
        const unknown = (type,summary)=>result.uncertainties.push(issue(type,a,summary,{subject,expression:a.expression}))
        if (kind==='uncertainty') {
          unknown(issueKind ?? 'unmodeled-boundary',message ?? 'Framework rule requires review')
          continue
        }
        const target = resourceName(name,a,shape)
        if (!target || !/^[\p{L}_][\p{L}\p{N}_.-]*$/u.test(target) || shape.dynamic) {
          unknown('dynamic-key',message ?? 'Resource or receiver is dynamic')
          continue
        }
        const key = domain+':'+(domain==='sql'?target.toLowerCase():target)
        if (kind==='resource') {
          invalid(a.symbolId,'Expected a declared symbol for a resource')
          const row = {...siteOf(a),kind,id:a.symbolId,name:target,...(domain==='sql' && {table:target})}
          result.resources.push(row)
          result.providers.push({...row,key})
        } else {
          const row = {...siteOf(a),kind,from:a.from,resourceName:target,method:shape.chain?.at(-1)?.name ?? kind}
          result.operations.push(row)
          result.consumers.push({...row,key})
        }
      }
      return result
    }
  }
}
