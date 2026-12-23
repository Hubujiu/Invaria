// Compose lexical origins, never filesystem containment. Neither a path
// spelling nor a declared root proves a runtime object or a resolved symlink.
export function composePath(outer,inner) {
  if (!outer || outer==='self') return inner
  if (!inner || inner==='self') return outer
  if (outer==='reset' || inner==='reset') return 'reset'
  if (outer==='outside' || inner==='outside') return 'outside'
  if (outer===inner && (outer==='child' || outer==='parent')) return outer
  return 'derived'
}

export function losesRoot(relation) {
  return relation==='outside' || relation==='reset'
}

// No attribution is implied for an extra, manually proposed target. Only
// report relations for roots actually reached by this operation.
export function operandEvidence(flow,id,selected) {
  if (!flow?.operand) return {}
  const relations = selected ?? flow.paths?.filter(p=>p.target===id).map(p=>p.relation)
  return {operand:flow.operand,...(relations?.length && {pathRelations:relations})}
}

// Several operand expressions may resolve to the same logical root. Keep
// each lexical relationship at the operation without multiplying resources.
export function pathOrigins() {
  const paths=new Map()
  function add(target,relation='self') {
    const item={target,relation}
    paths.set(JSON.stringify([target,relation]),item)
  }
  function fields() {
    if (!paths.size) return {}
    return {paths:[...paths.keys()].sort().map(key=>paths.get(key))}
  }
  return {add,fields}
}
