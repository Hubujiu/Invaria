import {locationKind,memoryState,exclusionProof} from '../core/access-contract.mjs'

export function excludedFrontiers(frontiers,symbols,binding,kind) {
  if (!binding || !kind || !frontiers.length) return
  const target=symbols.get(binding)
  const rows=new Map(), byReason={}
  for (const row of frontiers) {
    if (row.u?.status!=='pending') continue
    const proof=exclusionProof(row.u,target,kind,symbols)
    if (!proof) continue
    const {reason}=proof
    rows.set(row,proof)
    byReason[reason]=(byReason[reason] ?? 0)+1
  }
  if (rows.size) return {rows,summary:{total:rows.size,byReason}}
}

export const exclusionKernel={locationKind,memoryState,exclusionProof,excludedFrontiers}
