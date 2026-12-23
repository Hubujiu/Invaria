import {digest,siteOf} from './util.mjs'

// A function argument can escape without being called. Borrow an invocation
// only from the independently linked operation on its receiver. Fresh values
// have no addressable state but still depend on their native protocol.
export function callbackUses(rows,{symbols,resolve,conflicts,signature,read,observe}) {
  for (const {row,plugin} of rows) {
    const {receiver,method,argumentSite} = row.callback
    const target = receiver.symbol && resolve(receiver.symbol,receiver.imported)
    const provider = symbols.get(target)
    const protocol = receiver.protocol ?? provider?.protocol
    if (!protocol) continue
    if (receiver.symbol) {
      if (provider.kind!=='state' || provider.plugin!==plugin || !provider.operations?.some(op=>
        op.method===method && op.invokes===row.index)) continue
    } else {
      const guard = {owner:row.from,plugin,protocol,members:[method]}
      if (!conflicts([guard]).next().done) continue
    }
    const flow = read(row)
    if (!flow?.targets.length && !flow?.truncated) continue
    const evidence = {method,protocol,index:row.index,...(target && {receiver:target})}
    // Expression position is for navigation only. Moving an intact call up
    // or down a file must not change the evidence for its callback.
    const proof = digest([flow.digest,evidence,target && signature(target)])
    observe({...row,...argumentSite},plugin,
      {...flow,callback:{...evidence,call:siteOf(row)},digest:proof})
  }
}
