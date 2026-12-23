import {hash} from '../../../../core/util.mjs'

const absent = hash('u:undefined')

// A branch restricts operations inside its own lexical function. The host
// links the input to the exact call site before using this restriction.
export function branchArguments(ts,ast,{declarations,location,position,module}) {
  const {fn,unwrap,symbol,constant,reassigned,member} = ast
  const K = ts.SyntaxKind, guards = [], actuals = [], callShapes = [], unsafe = new Set()
  const functions = new Map()
  for (const [node,decl] of declarations) if (fn(node)) functions.set(decl.id,node)
  const decorated = n=>!!ts.getDecorators(n)?.length
  const offset = owner=>ts.getThisParameter(owner) ? 1 : 0
  function union(a,b) {
    const literals = [...new Set([...(a.literals ?? [a.literal]),...(b.literals ?? [b.literal])])].sort()
    if (literals.length>16) return
    return literals.length===1 ? {literal:literals[0]} : {literals}
  }

  function value(node,from,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node)
    if (ts.isConditionalExpression(n)) {
      const yes = value(n.whenTrue,from,depth+1), no = value(n.whenFalse,from,depth+1)
      if (yes && no && yes.sourceIndex===undefined && no.sourceIndex===undefined) return union(yes,no)
      return
    }
    if (n.kind===K.NullKeyword) return {literal:hash('n:null')}
    if (ts.isVoidExpression(n)) return {literal:absent}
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
      if (Number.isFinite(x)) return {literal:hash((Number.isSafeInteger(x) ? 'i:' : 'f:')+x)}
      return
    }
    if (!ts.isIdentifier(n)) return
    const ref = symbol(n), d = ref?.valueDeclaration
    // A local or imported binding can shadow the global undefined value.
    if (n.text==='undefined' && ref?.declarations?.length===0 && !reassigned.has(ref)) return {literal:absent}
    if (!d || ref.declarations?.length!==1 || reassigned.has(ref)) return
    if (constant(d) && ts.isIdentifier(d.name) && d.end<=n.pos) return value(d.initializer,from,depth+1)
    if (!ts.isParameter(d) || d.initializer || d.dotDotDotToken || !ts.isIdentifier(d.name)) return
    const owner = d.parent
    if (functions.get(from)!==owner || decorated(owner) ||
        ts.isClassLike(owner.parent) && decorated(owner.parent)) return
    // A non-strict JS function can bind a repeated name to its last
    // parameter even when the checker reports only the first declaration.
    if (owner.parameters.some(p=>p!==d && ts.isIdentifier(p.name) && p.name.text===d.name.text)) return
    // TypeScript erases the explicit 'this' parameter.
    const index = owner.parameters.indexOf(d) - offset(owner)
    if (index>=0) return {sourceIndex:index}
  }

  // Only compose tests on the same unmodified input. Unknown subexpressions
  // never supply the missing arms of an exhaustive finite set.
  function condition(node,from,depth=0,inline=true) {
    if (depth>16) return
    let n = unwrap(node), negate = false
    while (ts.isPrefixUnaryExpression(n) && n.operator===K.ExclamationToken) {
      negate = !negate
      n = unwrap(n.operand)
    }
    if (inline && ts.isCallExpression(n) && n.arguments.length===1 && !n.questionDotToken) {
      const index = value(n.arguments[0],from)?.sourceIndex
      const callee = unwrap(n.expression)
      if (index===undefined || !ts.isIdentifier(callee)) return
      const ref = symbol(callee), d = ref?.valueDeclaration
      if (!d || !constant(d) || !ts.isIdentifier(d.name) || ref.declarations.length!==1 ||
          reassigned.has(ref) || !d.initializer || d.end>n.pos) return
      const fn = unwrap(d.initializer), id = declarations.get(fn)?.id
      if (!id || !ts.isArrowFunction(fn) || fn.modifiers?.some(m=>m.kind===K.AsyncKeyword) ||
          fn.parameters.length!==1 || ts.isBlock(fn.body) || observable(fn.body)) return
      const test = condition(fn.body,id,depth+1,false)
      if (test?.index===0) return {...test,from,index,when:test.when!==negate}
      return
    }
    if (!ts.isBinaryExpression(n)) return
    const op = n.operatorToken.kind
    if (op===K.BarBarToken || op===K.AmpersandAmpersandToken) {
      const when = op===K.BarBarToken
      const a = condition(n.left,from,depth+1,inline), b = condition(n.right,from,depth+1,inline)
      if (a?.when!==when || b?.when!==when || a.index!==b.index) return
      const values = union(a,b)
      if (values) return {from,index:a.index,...values,when:when!==negate}
      return
    }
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

  function observable(n) {
    if (fn(n)) return n.name && ts.isComputedPropertyName(n.name) && observable(n.name)
    return ts.isCallExpression(n) || ts.isNewExpression(n) || member(n) || ts.forEachChild(n,observable)
  }
  function fallback(p,from) {
    const owner = functions.get(from)
    if (!p.initializer || p.dotDotDotToken || owner!==p.parent || decorated(p) || decorated(owner) ||
        ts.isClassLike(owner.parent) && decorated(owner.parent) || !observable(p.initializer)) return
    const index = owner.parameters.indexOf(p) - offset(owner)
    // The default tests the original argument even if the body reassigns
    // the parameter. A destructured element can have a separate default.
    if (index>=0) span({from,index,literal:absent,when:true},p.initializer)
  }

  function visit(n,from) {
    // A generator's body has a separate execution site but reads the
    // lexical parameters of the original factory.
    if (ts.isBlock(n) && fn(n.parent) && n.parent.asteriskToken && n===n.parent.body)
      functions.set(from,n.parent)
    if (ts.isParameter(n)) fallback(n,from)
    else if (ts.isIfStatement(n)) branch(n,from)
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
    const site = location(n), missing = []
    if (imported && to.startsWith(site.file+'#')) return
    for (const [index,arg] of args.entries()) {
      if (ts.isSpreadElement(arg)) return
      const input = value(arg,from)
      if (input?.literal===absent) missing.push(index)
      if (input) actuals.push({...site,from,to,index,...input,...(imported && {imported:true})})
    }
    // Omission is known only past a fixed argument list. An unrecognized
    // expression still occupies its slot. A rest parameter receives an array.
    const target = functions.get(to)
    // The caller need not know the signature of an imported function.
    // Keep an unadjusted list only, never an inferred .call or .apply.
    if (args===n.arguments && (imported || target?.parameters.length))
      callShapes.push({...site,from,to,positional:args.length,...(imported && {imported:true}),
        ...(missing.length && {absent:missing})})
    if (!target) return
    const skip = offset(target)
    for (let i=args.length+skip;i<target.parameters.length;i++) {
      if (target.parameters[i].dotDotDotToken) break
      actuals.push({...site,from,to,index:i-skip,literal:absent})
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
    for (const [key,rows] of [['guards',guards],['actuals',actuals],['callShapes',callShapes]]) {
      const stable = rows.filter(row=>!unsafe.has(row.from) && !unsafe.has(declarations.get(functions.get(row.from))?.id))
      if (stable.length) syntax[key] = stable
    }
  }
  return {visit,call,invocation,finish}
}
