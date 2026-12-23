// Join the imported object at the call site to the exact declared parameter
// that writes its member. Neither side by itself establishes a mutation.
export function* importedWrites(anchors) {
  const parameters = new Map()
  for (const d of anchors) if (d.parameterWrites) parameters.set(d.symbolId,d)
  for (const d of anchors) {
    for (const key of d.mutates ?? []) yield {key,sites:[d]}
    for (const [root,path] of d.memberMutations ?? []) yield {key:root+'.'+path.join('.'),sites:[d]}
    const forwarded = d.forwardedImports
    if (!forwarded) continue
    const target = parameters.get(forwarded.target)
    for (const {index,name,path} of target?.parameterWrites ?? []) {
      for (const [slot,origin] of forwarded.origins) if (slot===index || slot===name) {
        const key = origin+(origin.endsWith('#')?'':'.')+path.join('.')
        yield {key,sites:[d,target]}
      }
    }
  }
}
