import { storageUse } from './relations.mjs'

// Optional capabilities on a logical resource. Framework and adapter names
// do not decide whether an interpretation needs its own provider evidence.
export function storageProvider(s) {
  return !!(s?.storageClass || s?.storageType || s?.storageConfig || s?.storageBasis ||
    s?.storageInputs || s?.storageInputsIncomplete || s?.storageProviders)
}

export const incompleteStorage = s=>!!(s?.storageConfig?.incomplete || s?.storageInputsIncomplete)

// Field declarations contribute review scope, even when the specific
// operation was not witnessed. Only observed uses can support a write.
export function relatedStores(u,symbols) {
  if (u.subject.effectBound!=='may-write') return []
  const fields=symbols.get(u.subject.targetSymbol)?.fileFields ?? []
  return [...fields,...(u.storageUses ?? [])].map(row=>row.storage).filter(Boolean)
}

// Hints may add evidence found in excerpts, never remove the original
// obligations. A pair of readers can name a subset without closing the site.
export function coversStorage(u,hints,kind,targets,symbols) {
  const covered=use=>use.storage && !use.incomplete && kind==='write' &&
    targets.includes(use.storage) && !incompleteStorage(symbols.get(use.storage))
  if (!hints.every(covered)) return false
  for (const use of u.storageUses ?? []) {
    if (!storageUse(u,use,symbols) || !covered(use) ||
        !hints.some(h=>h.from===use.from && h.method===use.method && h.storage===use.storage)) return false
  }
  if (targets.some(id=>incompleteStorage(symbols.get(id)))) return false
  const associated=new Set(relatedStores(u,symbols))
  return targets.every(id=>!storageProvider(symbols.get(id)) && !associated.has(id) ||
    hints.some(h=>h.storage===id))
}
