import {hash} from '../../../../core/util.mjs'

// A branch restricts operations inside its own lexical function. The host
// links the input to the exact call site before using this restriction.
export function branchArguments(ts,ast,{declarations,location,position,module}) {
  const {fn,unwrap,symbol,constant,reassigned} = ast
  const K = ts.SyntaxKind, guards = [], actuals = [], unsafe = new Set()
  const functions = new Map()
  for (const [node,decl] of declarations) if (fn(node)) functions.set(decl.id,node)
  const decorated = n=>!!ts.getDecorators(n)?.length

  function value(node,from,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node)
    if (ts.isStringLiteralLike(n)) {
      // UTF-8 hashing would collapse distinct unpaired surrogates.
      if (n.text.isWellFormed()) return {literal:hash('s:'+n.text)}
      return
    }
    if (n.kind===K.TrueKeyword || n.kind===K.FalseKeyword) return {literal:hash('b:'+(n.kind===K.TrueKeyword))}
    const signed = ts.isPrefixUnaryExpression(n) && (n.operator===K.PlusToken || n.operator===K.MinusToken)
    const number = signed ? unwrap(n.operand) : n
    if (ts.isNumericLiteral(number)) {
      const x = Number(number.text) * (signed && n.operator===K.MinusToken ? -1 : 1)
      if (Number.isSafeInteger(x)) return {literal:hash('i:'+x)}
      return
    }
    if (!ts.isIdentifier(n)) return
    const ref = symbol(n), d = ref?.valueDeclaration
    if (!d || ref.declarations?.length!==1 || reassigned.has(ref)) return
    if (constant(d) && ts.isIdentifier(d.name) && d.end<=n.pos) return value(d.initializer,from,depth+1)
    if (!ts.isParameter(d) || d.initializer || d.dotDotDotToken || !ts.isIdentifier(d.name)) return
    const owner = d.parent
    if (functions.get(from)!==owner || owner.asteriskToken || decorated(owner) ||
        ts.isClassLike(owner.parent) && decorated(owner.parent)) return
    // A non-strict JS function can bind a repeated name to its last
    // parameter even when the checker reports only the first declaration.
    if (owner.parameters.some(p=>p!==d && ts.isIdentifier(p.name) && p.name.text===d.name.text)) return
    // TypeScript erases the explicit 'this' parameter.
    const index = owner.parameters.indexOf(d) - (ts.getThisParameter(owner) ? 1 : 0)
    if (index>=0) return {sourceIndex:index}
  }

  function condition(node,from) {
    let n = unwrap(node), negate = false
    while (ts.isPrefixUnaryExpression(n) && n.operator===K.ExclamationToken) {
      negate = !negate
      n = unwrap(n.operand)
    }
    if (!ts.isBinaryExpression(n)) return
    const op = n.operatorToken.kind
    if (op!==K.EqualsEqualsEqualsToken && op!==K.ExclamationEqualsEqualsToken) return
    const left = value(n.left,from), right = value(n.right,from)
    if (!left || !right) return
    const index = left.sourceIndex ?? right.sourceIndex
    const literal = left.literal ?? right.literal
    if (index!==undefined && literal) return {from,index,literal,when:(op===K.EqualsEqualsEqualsToken)!==negate}
  }

  function span(test,first,last=first,positive=true) {
    if (!first) return
    const stop = position(last.end)
    guards.push({...location(first),end:stop.line+1,endColumn:stop.character+1,
      ...test,when:positive ? test.when : !test.when})
  }
  function exits(n) {
    while (n && ts.isBlock(n)) n = n.statements.at(-1)
    return !!n && (ts.isReturnStatement(n) || ts.isThrowStatement(n) ||
      ts.isBreakStatement(n) || ts.isContinueStatement(n))
  }
  function branch(n,from) {
    const test = condition(n.expression,from)
    if (!test) return
    span(test,n.thenStatement)
    span(test,n.elseStatement,n.elseStatement,false)
    // An abrupt arm also guards the remaining siblings. Never extend the
    // range beyond this block, into a different case, catch or finally.
    const yes = exits(n.thenStatement), no = exits(n.elseStatement)
    if (yes===no || !n.parent.statements) return
    const siblings = n.parent.statements
    span(test,siblings[siblings.indexOf(n)+1],siblings.at(-1),no)
  }
  function selection(n,from) {
    const index = value(n.expression,from)?.sourceIndex
    const {clauses} = n.caseBlock
    if (index===undefined || clauses.length>16) return
    const labels = clauses.map(c=>ts.isCaseClause(c) ? value(c.expression,from)?.literal : null)
    if (labels.includes(undefined) || new Set(labels).size!==labels.length) return
    for (const [i,clause] of clauses.entries()) {
      // A second label or an unterminated predecessor can enter this body
      // without matching its own case. Case expressions themselves run
      // during selection, before the corresponding body is chosen.
      if (i && !exits(clauses[i-1].statements.at(-1))) continue
      const statements = clause.statements, when = labels[i]!==null
      for (const literal of when ? [labels[i]] : labels) if (literal)
        span({from,index,literal,when},statements[0],statements.at(-1))
    }
  }

  function visit(n,from) {
    if (ts.isIfStatement(n)) branch(n,from)
    else if (ts.isSwitchStatement(n)) selection(n,from)
    else if (ts.isConditionalExpression(n)) {
      const test = condition(n.condition,from)
      if (!test) return
      span(test,n.whenTrue)
      span(test,n.whenFalse,n.whenFalse,false)
    } else if (ts.isWithStatement(n) || ts.isIdentifier(n) && (n.text==='eval' || n.text==='arguments')) {
      // A nested closure can change the containing binding via direct eval.
      unsafe.add(from)
      for (let p=n.parent;p;p=p.parent) if (fn(p)) unsafe.add(declarations.get(p)?.id)
    }
  }

  function call(n,from,to,imported=false,args=n.arguments) {
    if (!to || from!==module && !functions.has(from)) return
    const site = location(n)
    if (imported && to.startsWith(site.file+'#')) return
    for (const [index,arg] of args.entries()) {
      if (ts.isSpreadElement(arg)) break
      const input = value(arg,from)
      if (input) actuals.push({...site,from,to,index,...input,...(imported && {imported:true})})
    }
  }
  function invocation(n,from,to) {
    // An open invocation may carry inputs only for a branded private
    // method. Public methods (including TS private) can be overridden.
    const method = unwrap(n.expression)
    if (!ts.isPropertyAccessExpression(method) || !ts.isPrivateIdentifier(method.name) ||
        unwrap(method.expression).kind!==K.ThisKeyword) return
    const decl = functions.get(to)
    if (decl && ts.isMethodDeclaration(decl) && symbol(method.name)?.valueDeclaration===decl &&
        !decorated(decl) && !decorated(decl.parent)) call(n,from,to)
  }
  function finish(syntax) {
    for (const [key,rows] of [['guards',guards],['actuals',actuals]]) {
      const stable = rows.filter(row=>!unsafe.has(row.from))
      if (stable.length) syntax[key] = stable
    }
  }
  return {visit,call,invocation,finish}
}
