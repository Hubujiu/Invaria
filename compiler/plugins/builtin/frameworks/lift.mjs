import { issue } from '../../../core/facts.mjs'
import { siteOf } from '../../../core/util.mjs'
import { python } from '../python.mjs'

export const literal = arg => arg?.kind === 'literal' ? arg.value : undefined
export const method = a => a.chain?.at(-1)?.name
export const local = a => ({ ...siteOf(a),from:a.from })
export const databaseName = s => typeof s === 'string' && /^(?:[\w-]+\.(?:db|sqlite3?)|:memory:)$/.test(s)
export const calls = anchors => anchors.filter(a => a.kind === 'call-anchor')
export const declarations = ({ anchors, imported }) => [...anchors,...imported].filter(a => a.kind === 'decl-anchor')

// A common accumulator makes consumption explicit. It does not manufacture
// effects for handles, builders or declarations with no terminal operation.
export function framework(id, languages, inspect, extra = {}) {
  return {
    manifest:{ id, kind:'framework', languages, version:'3.0.0',
      sample:{params:{file:'',anchors:[],imported:[],ir:{symbols:[],anchors:[]}}},...extra },
    async lift(input) {
      const result = { consumedAnchorIds:[],resources:[],operations:[],providers:[],consumers:[],uncertainties:[] }
      const batch = [], consumed = new Set()
      const consume = a => consumed.add(a.id)
      function uncertain(a, kind, summary, ref = {}, code) {
        consume(a)
        const row = issue(kind,a,summary,{ code,expression:a.expression,
          subject:{kind:'resource',effectBound:'may-write',...ref} })
        result.uncertainties.push(row)
        return row
      }
      // A named resource may live outside SQL. Only database declarations
      // participate in SQL name matching and table ambiguity checks.
      function declareResource(a, details) {
        if (a.file !== input.file) return
        consume(a)
        const row = { ...siteOf(a),id:a.symbolId,name:a.name,kind:'resource',...details }
        result.resources.push(row)
        return row
      }
      function resource(a, table, database) {
        if (a.file !== input.file) return
        if (!table) return uncertain(a,'dynamic-query','Resource name is dynamic')
        const row = declareResource(a,{table,...(database && {database})})
        result.providers.push({ ...row,key:'sql:' + table.toLowerCase() })
      }
      function use(a,table,kind,verb,database) {
        if (typeof table !== 'string' || !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(table))
          return uncertain(a,'dynamic-query','Table cannot be uniquely identified')
        consume(a)
        const row = { ...local(a),resourceName:table,kind,method:verb,...(database && {database}) }
        result.operations.push(row)
        result.consumers.push({ ...row,key:'sql:' + table.toLowerCase() })
      }
      function query(a, sql, database, multi = false) {
        consume(a)
        if (!databaseName(database)) return uncertain(a,'unbound-client','Connection or database is not statically bound')
        if (typeof sql !== 'string') return uncertain(a,'dynamic-query','Statement depends on runtime data')
        batch.push({ a,sql,database,multi })
      }
      function foreign(a,name,signature,kind = 'call',library) {
        consume(a)
        result.consumers.push({ ...local(a),key:'abi:' + name,name,signature,kind,...(library && { library }) })
      }
      function unbound(a,sql) {
        consume(a)
        batch.push({a,sql,referencesOnly:true})
      }
      inspect(input,{consume,uncertain,declareResource,resource,use,query,unbound,foreign})
      if (batch.length) {
        const { results } = await python('statements',batch.map(({sql,multi,referencesOnly}) => ({sql,multi,referencesOnly})))
        for (const [i,{a,database}] of batch.entries()) {
          if (batch[i].referencesOnly) {
            const names = results[i].names
            uncertain(a,'unbound-client','No statically verified database client',
              names?.length===1 ? {resourceName:names[0]}:{})
          } else if (results[i].problem) uncertain(a,'dynamic-query',results[i].problem)
          else for (const operation of results[i].uses) use(a,operation.table,operation.kind,operation.method,database)
        }
      }
      result.consumedAnchorIds = [...consumed]
      return result
    }
  }
}
