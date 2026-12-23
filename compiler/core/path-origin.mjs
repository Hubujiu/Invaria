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
