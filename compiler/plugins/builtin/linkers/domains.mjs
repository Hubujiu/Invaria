import { linkIssue, supportsOperation } from '../../../core/facts.mjs'
import { returnedContract } from '../../../core/access-contract.mjs'
import { siteOf, unique } from '../../../core/util.mjs'

function linker(id,domain,resolve) {
  return {
    manifest:{ id,kind:'linker',version:'3.0.0',domains:[domain],sample:{params:{key:domain+':probe',providers:[],consumers:[]}} },
    link({ key,providers,consumers }) {
      const facts = { calls:[],accesses:[],references:[],uncertainties:[] }
      const domains = unique(consumers.map(c => c.database ?? c.library).filter(Boolean))
      for (const c of consumers) {
        const p = providers.length === 1 && providers[0]
        const site = { ...siteOf(c),from:c.from,via:{domain,key},...(c.proof && {proof:c.proof}) }
        if (!p || domains.length > 1) {
          facts.uncertainties.push(linkIssue(c,providers,
            (providers.length || domains.length > 1 ? 'Ambiguous ' : 'Missing ') + key))
          continue
        }
        if (c.kind==='escape' && domain==='source') {
          if (p.kind==='function') {
            facts.references.push({...site,to:p.id,context:'callback'})
            facts.uncertainties.push(linkIssue(c,providers,'Callback is passed as a value','callback-escape'))
          } else if (p.kind==='state') facts.uncertainties.push(linkIssue(c,providers,'Mutable state passed as a value','mutable-alias'))
          continue
        }
        const problem = resolve(c,p)
        if (problem || !['call','read','write','reference'].includes(c.kind)) {
          facts.uncertainties.push(linkIssue(c,providers,problem ?? 'Unproven effect on ' + p.name,
            c.uncertainKind ?? (problem ? 'ambiguous-link':'mutable-alias')))
          continue
        }
        if (c.kind === 'call') facts.calls.push({ ...site,to:p.id })
        else if (c.kind === 'reference') facts.references.push({ ...site,to:p.id,context:c.context ?? 'callback' })
        else {
          const contract = c.kind==='write' && c.resultUsed && c.requiresOperation && returnedContract(p.operations,c.method)
          facts.accesses.push({ ...site,binding:p.id,kind:c.kind,method:c.method ?? c.kind,
            ...(contract && {contract}),...(c.previous && {previous:c.previous}) })
        }
      }
      return facts
    }
  }
}

export const source = linker('linker-source','source',(c,p) => {
  const expected = ['call','reference'].includes(c.kind) ? 'function' : 'state'
  if (p.kind !== expected) return 'Unconfirmed ' + expected + ' binding ' + p.name
  if (c.requiresOperation && !supportsOperation(p,c))
    return 'Unconfirmed operation ' + c.method + ' on ' + p.name
})
export const abi = linker('linker-c-abi','abi',(c,p) => {
  if (!c.signature || c.signature !== p.signature ||
      p.kind !== (c.kind === 'call' ? 'function' : 'state') ||
      [c.platform,p.platform].some(s => s && s !== 'x86_64-unknown-linux-gnu'))
    return 'Incompatible or unsupported ABI signature ' + c.key
})
export const sql = linker('linker-sql-schema','sql',(c,p) => {
  if (c.database && p.database && c.database !== p.database) return 'Database identity mismatch ' + c.key
  if (!['read','write'].includes(c.kind)) return 'Unknown table operation ' + c.key
})
