// Only filter result transfers. The ordinary visitor still sees every call,
// including expressions evaluated before a finally block replaces a return.
const results = new WeakMap()

export function returning(ts,ast,statement) {
  let owner = statement.parent
  while (owner && !ast.fn(owner)) owner = owner.parent
  if (!owner || owner.asteriskToken || owner.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword)) return false
  if (!results.has(owner)) results.set(owner,collect(ts,ast,owner.body))
  return results.get(owner).has(statement)
}

function collect(ts,{unwrap},body) {
  const returns = new Set(), K = ts.SyntaxKind
  function truth(expression) {
    const n = unwrap(expression)
    if (n.kind===K.TrueKeyword) return true
    if (n.kind===K.FalseKeyword || n.kind===K.NullKeyword) return false
    if (ts.isStringLiteralLike(n)) return !!n.text
    if (ts.isNumericLiteral(n)) return !!Number(n.text)
    if (ts.isPrefixUnaryExpression(n) && n.operator===K.ExclamationToken) {
      const value = truth(n.operand)
      if (value!==undefined) return !value
    }
  }
  // Keep the ways execution can resume within this function. A jump skips
  // siblings until the corresponding loop, switch or label handles it.
  const next = ()=>new Set(['next'])
  function sequence(statements) {
    let exits = next()
    for (const stmt of statements) {
      if (!exits.delete('next')) break
      exits = exits.union(visit(stmt))
    }
    return exits
  }
  function visit(n) {
    if (ts.isReturnStatement(n)) {
      returns.add(n)
      return new Set()
    }
    if (ts.isThrowStatement(n)) return new Set()
    if (ts.isBreakStatement(n) || ts.isContinueStatement(n)) {
      const jump = ts.isBreakStatement(n) ? 'break' : 'continue'
      return new Set([n.label ? jump+' '+n.label.text : jump])
    }
    if (ts.isBlock(n)) return sequence(n.statements)
    if (ts.isIfStatement(n)) {
      const test = truth(n.expression)
      if (test===true) return visit(n.thenStatement)
      const other = n.elseStatement ? visit(n.elseStatement) : next()
      return test===false ? other : visit(n.thenStatement).union(other)
    }
    if (ts.isTryStatement(n)) {
      // Only normal completion of finally can preserve a pending return.
      const exits = n.finallyBlock ? visit(n.finallyBlock) : next()
      if (!exits.delete('next')) return exits
      const paths = exits.union(visit(n.tryBlock))
      return n.catchClause ? paths.union(visit(n.catchClause.block)) : paths
    }
    if (ts.isSwitchStatement(n)) {
      let exits = new Set()
      const {clauses} = n.caseBlock
      for (const clause of clauses) {
        // Each label is a possible entry. Fallthrough from an earlier
        // clause reaches this one, not the statement following the switch.
        exits.delete('next')
        exits = exits.union(sequence(clause.statements))
      }
      if (exits.delete('break') || !clauses.some(ts.isDefaultClause)) exits.add('next')
      return exits
    }
    if (ts.isLabeledStatement(n)) {
      const exits = visit(n.statement)
      if (exits.delete('break '+n.label.text)) exits.add('next')
      return exits
    }
    if (ts.isIterationStatement(n,false)) {
      const once = ts.isDoStatement(n)
      const test = ts.isForStatement(n) ? (n.condition ? truth(n.condition) : true) :
        once || ts.isWhileStatement(n) ? truth(n.expression) : undefined
      if (!once && test===false) return next()
      const exits = visit(n.statement)
      let repeat = exits.delete('next')
      if (exits.delete('continue')) repeat = true
      for (let p=n.parent; ts.isLabeledStatement(p); p=p.parent) {
        if (exits.delete('continue '+p.label.text)) repeat = true
      }
      if (exits.delete('break') || test!==true && (!once || repeat)) exits.add('next')
      return exits
    }
    if (ts.isWithStatement(n)) return visit(n.statement)
    // Nested functions have their own result sets.
    return next()
  }
  visit(body)
  return returns
}
