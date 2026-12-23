import { digest } from './util.mjs'

// Compute one digest per strongly connected component. Visiting a shared
// helper once per binding would make long call chains quadratic. Iterative
// Tarjan also keeps mutually recursive and very deep programs off the JS stack.
export function componentDigests(node) {
  const done = new Map()
  return start=>{
    if (done.has(start)) return done.get(start)
    const stack = [], open = [], visiting = new Map()
    let sequence = 0
    function visit(id) {
      const frame = {id,index:sequence,low:sequence++,next:0,targets:node(id).targets}
      stack.push(frame)
      open.push(id)
      visiting.set(id,frame)
    }
    visit(start)
    while (stack.length) {
      const current = stack.at(-1)
      if (current.next<current.targets.length) {
        const next = current.targets[current.next++]
        if (done.has(next)) continue
        const prior = visiting.get(next)
        if (prior) current.low = Math.min(current.low,prior.index)
        else visit(next)
        continue
      }
      stack.pop()
      const parent = stack.at(-1)
      if (parent) parent.low = Math.min(parent.low,current.low)
      if (current.low!==current.index) continue
      const ids = []
      do {
        const id = open.pop()
        visiting.delete(id)
        ids.push(id)
      } while (ids.at(-1)!==current.id)
      // Successors outside this component are already sealed. For internal
      // links keep only the destination ID. Sort to eliminate DFS root order.
      const sha = digest(ids.sort().map(id=>{
        const {local,targets} = node(id)
        return [id,local,targets.map(key=>[key,done.get(key)])]
      }))
      for (const id of ids) done.set(id,sha)
    }
    return done.get(start)
  }
}
