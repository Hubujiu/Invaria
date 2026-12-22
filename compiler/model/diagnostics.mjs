import { digest, siteOf } from '../core/util.mjs'

export function reporter(model) {
  const counts = new Map()
  return function report(rule,site,message,extra = {}) {
    const identity = digest([model.variant, rule, site.file, site.from, site.to, site.binding, site.method,
      extra.entity, extra.uncertaintyId, message])
    const n = counts.get(identity) ?? 0
    counts.set(identity,n+1)
    const diagnostic = { id:digest([identity,n]).slice(0,16), rule,...siteOf(site),message,
      action:'block',provenance:site.provenance ?? 'static',
      ...(site.uncertaintyId && {uncertaintyId:site.uncertaintyId}),...extra }
    model.diagnostics.push(diagnostic)
    return diagnostic
  }
}
