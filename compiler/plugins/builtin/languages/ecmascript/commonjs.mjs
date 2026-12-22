// Only a single, unconditional assignment to an unshadowed module binding
// proves a CommonJS export. Ambiguous assignments never pick a last writer.
export function commonExports(ts,sf,{walk,unwrap},ambiguous) {
  const members = new Map()
  let root, unstable = false
  const local = name=>sf.locals?.get(name)?.declarations?.some(n=>
    ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isImportSpecifier(n))
  function add(key,value,direct) {
    if (!direct || members.has(key)) {
      ambiguous(value,'Conditional or repeated export '+key)
      members.set(key,null)
    } else members.set(key,unwrap(value))
  }
  walk(sf,n=>{
    if (!ts.isBinaryExpression(n) || n.operatorToken.kind!==ts.SyntaxKind.EqualsToken) return
    let left = n.left,key
    if (ts.isPropertyAccessExpression(left) && left.getText()!=='module.exports') {
      key = left.name.text
      left = left.expression
    }
    if (!['module.exports','exports'].includes(left.getText()) || local(left.getText().split('.')[0])) return
    const direct = ts.isExpressionStatement(n.parent) && n.parent.parent===sf
    if (key) return add(key,n.right,direct)
    if (root || !direct || left.getText()==='exports') unstable = true
    root = unwrap(n.right)
  })
  if (root && (members.size || unstable)) {
    ambiguous(root,'CommonJS module object may have been replaced')
    return new Map()
  }
  if (root && ts.isObjectLiteralExpression(root)) {
    for (const p of root.properties) {
      if (!(ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) ||
          ts.isComputedPropertyName(p.name)) {
        ambiguous(p,'Computed or open CommonJS export object')
        return new Map()
      }
      add(p.name.text,ts.isMethodDeclaration(p)?p:p.initializer ?? p.name,true)
    }
  } else if (root) add('default',root,true)
  return members
}
