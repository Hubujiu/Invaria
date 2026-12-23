import { containerType } from './collections.mjs'

// A use in another file may be a path projection. Mark only runtime values
// whose category survives forwarding. A type annotation, a mutable public
// property, or an object which could be a URL or Buffer cannot prove that.
export function classifyValues(ts,ast,files,declarations,fields) {
  const {symbol,unwrap,constant,reassigned} = ast, K = ts.SyntaxKind
  function stable(name) {
    const ref = symbol(name), decl = ref?.valueDeclaration
    if (ref?.declarations?.length===1 && decl && constant(decl) && ts.isIdentifier(decl.name) &&
        !reassigned.has(ref)) return decl
  }
  function infer(node,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node)
    if (ts.isIdentifier(n)) return infer(stable(n)?.initializer,depth+1)
    if (n.kind===K.TrueKeyword || n.kind===K.FalseKeyword) return 'boolean'
    if (n.kind===K.NullKeyword) return 'null'
    if (files.descriptor(n) || ts.isPrefixUnaryExpression(n) &&
        [K.PlusToken,K.MinusToken].includes(n.operator) && ts.isNumericLiteral(unwrap(n.operand))) return 'number'
    const protocol = containerType(ts,ast,n)
    if (protocol && protocol!=='Object') return 'collection'
  }
  for (const [decl,item] of declarations) {
    if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) || stable(decl.name)!==decl) continue
    const kind = infer(decl.initializer)
    if (kind) item.valueKind = kind
  }
  if (!fields?.initializers.size) return
  // A private write may target a different instance through a parameter.
  // Even when that receiver is unresolved the lexical brand is visible.
  const written = new Set()
  for (const n of ast.mutations) if (ts.isPropertyAccessExpression(n) && ts.isPrivateIdentifier(n.name))
    written.add(n.name.text)
  for (const {slot} of fields.initializers.values()) {
    if (!slot.branded || !slot.initial || written.has(slot.decl.name.text)) continue
    const kind = infer(slot.initial)
    if (kind) slot.data.valueKind = kind
  }
}
