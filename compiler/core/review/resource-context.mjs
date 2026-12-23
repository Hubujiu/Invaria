import { incompleteStorage } from '../resources.mjs'
import { storageUse } from '../relations.mjs'

// Use the plugin's identified declarations, never a guessed member name.
// A language-specific extractor may already have supplied narrower hints,
// including a withdrawn identity. Do not reintroduce it here.
export function resourceContext(u,symbols,{context,collected,add}) {
  if (!u.storageUses?.length || context.issue.storageHints) return
  context.issue.storageHints=u.storageUses.map(use=>{
    const {from,method,storage}=use
    const target=symbols.get(storage)
    let incomplete=use.incomplete || incompleteStorage(target) || !storageUse(u,use,symbols)
    function requireSource(id,role) {
      if (!id || !symbols.has(id)) { incomplete=true; return }
      add(id,role)
      if (!collected.has(id)) incomplete=true
    }
    requireSource(from,'dependency')
    if (storage) requireSource(storage,'storage')
    if (target?.storageClass) requireSource(target.storageClass,'provider')
    for (const id of target?.storageInputs ?? []) requireSource(id,'dependency')
    for (const provider of target?.storageProviders ?? []) {
      requireSource(provider.id,'storage-backend')
      for (const id of provider.bases) requireSource(id,'provider')
      for (const id of provider.methods) requireSource(id,'member')
    }
    // Raw settings files require a trusted language-specific selector.
    if (target?.storageConfig) incomplete=true
    return {from,method,storage,...(incomplete && {incomplete:true})}
  })
}
