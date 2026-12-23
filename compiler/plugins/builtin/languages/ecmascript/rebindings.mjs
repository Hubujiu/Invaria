import {containerType} from './collections.mjs'

// A private slot may rotate between several instances of the same native
// container. Reuse only the protocol, never the identity of an earlier
// instance. All replacement sites must support it, regardless of source order.
export function privateRebindings(ts,ast,{declarations,initialized,scopes,context,lookup,changed}) {
  const {mutations,unwrap,outer} = ast, links = new Map(), sites = new Map(), invalid = new Set()
  function link(a,b) {
    if (!links.has(a)) links.set(a,new Set())
    links.get(a).add(b)
  }
  function declaration(node) {
    // A static helper can change another object's private slot. Even when
    // its receiver has no type information, the brand is lexically scoped.
    const name = node.name.text
    for (let p=node.parent;p;p=p.parent) if (ts.isClassLike(p)) {
      if (p.members.some(m=>m.name && ts.isPrivateIdentifier(m.name) && m.name.text===name))
        return declarations.get(p)?.get('private:'+name.slice(1))
    }
  }
  for (const node of mutations) {
    if (!ts.isPropertyAccessExpression(node) || !ts.isPrivateIdentifier(node.name)) continue
    const left = outer(node), op = left.parent
    if (initialized.has(op)) continue
    const slot = declaration(node)
    if (!slot?.protocol || slot.protocol==='Object') continue
    if (!sites.has(slot)) sites.set(slot,new Set())
    if (!ts.isBinaryExpression(op) || op.left!==left || op.operatorToken.kind!==ts.SyntaxKind.EqualsToken ||
        lookup(node)!==slot || unwrap(node.expression).kind!==ts.SyntaxKind.ThisKeyword) {
      invalid.add(slot)
      continue
    }
    const rhs = unwrap(op.right)
    sites.get(slot).add(op)
    if (containerType(ts,ast,rhs)===slot.protocol) continue
    const other = ts.isPropertyAccessExpression(rhs) && unwrap(rhs.expression).kind===ts.SyntaxKind.ThisKeyword && lookup(rhs)
    if (!other?.branded || other.protocol!==slot.protocol || slot.decl.parent!==other.decl.parent) {
      invalid.add(slot)
      continue
    }
    link(slot,other)
    link(other,slot)
  }
  if (links.size) ast.writes.each(node=>{
    // A copied reference can carry a patch in either direction. Include
    // projected helper arguments even when only one endpoint is reassigned.
    const slot = lookup(node) ?? (ts.isPropertyAccessExpression(node) &&
      ts.isPrivateIdentifier(node.name) && declaration(node))
    if (links.has(slot)) invalid.add(slot)
  },true)
  const seen = new Set(), stable = new Set()
  for (const slot of sites.keys()) {
    if (seen.has(slot)) continue
    const group = new Set([slot])
    for (const item of group) {
      seen.add(item)
      for (const peer of links.get(item) ?? []) group.add(peer)
    }
    if (group.size>16 || [...group].some(item=>invalid.has(item) || changed.has(item))) {
      for (const item of group) invalid.add(item)
      continue
    }
    const members = [...group].map(item=>item.id)
    for (const item of group) {
      stable.add(item)
      // Bind both declarations and every replacement to the review. A
      // changed supplier in a copy chain must invalidate its consumers.
      if (group.size>1) {
        scopes.get(item.decl).peers = members
        item.data.possibleAliases = members.filter(id=>id!==item.id).sort()
      }
      for (const op of sites.get(item) ?? [])
        scopes.set(op,{id:item.id,kind:item.data.slot.kind,ctor:context(op)})
    }
  }
  return {stable,invalid}
}
