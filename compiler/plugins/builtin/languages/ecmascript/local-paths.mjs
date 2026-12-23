// Account for every lexical write before choosing a local path. The result
// of an ordinary lookup still takes precedence, including any shadow guard.
export function localPaths(ts,ast,{files,declarations,parameters,payload,projectPath}) {
  const {fn,outer,symbol,unwrap,walk}=ast, K=ts.SyntaxKind
  const indexed=new WeakMap(), producers=new WeakMap()

  function stores(owner) {
    if (indexed.has(owner)) return indexed.get(owner)
    const sites=new Map()
    let opaque=false
    walk(owner,n=>{
      const callee=ts.isCallExpression(n) && unwrap(n.expression)
      if (ts.isWithStatement(n) || callee && ts.isIdentifier(callee) && callee.text==='eval' ||
          ts.isIdentifier(n) && n.text==='arguments') opaque=true
      if (!ts.isIdentifier(n) || !ts.isAssignmentTarget(outer(n))) return
      const ref=symbol(n)
      if (!sites.has(ref)) sites.set(ref,[])
      sites.get(ref).push(n)
    })
    const result=opaque ? undefined : sites
    indexed.set(owner,result)
    return result
  }

  function options(node,site,from,result=false) {
    const expr=unwrap(node), path=ts.isCallExpression(expr) && files.derived(expr)
    if (result && !path) return
    const root=path ? unwrap(path.base) : expr
    if (!ts.isIdentifier(root) || files.descriptor(root)) return
    const ref=symbol(root), d=ref?.valueDeclaration
    if (!d || ref.declarations?.length!==1 || !ts.isParameter(d) && !ts.isVariableDeclaration(d) ||
        !ts.isIdentifier(d.name)) return
    const use=result ? site : outer(site).parent
    if (!ts.isReturnStatement(use) && !ts.isExpressionStatement(use)) return
    const body=use.parent, owner=body.parent
    if (!ts.isBlock(body) || !fn(owner) || owner.body!==body || declarations.get(owner)?.id!==from) return
    let choices
    if (ts.isParameter(d) && d.parent===owner && !d.dotDotDotToken && !d.initializer && parameters(owner).includes(d))
      choices=[d]
    else if (ts.isVariableDeclaration(d) && d.parent.flags & ts.NodeFlags.Let &&
        d.parent.parent.parent===body && d.end<root.pos) choices=[d.initializer]
    else return
    const sites=stores(owner), writes=sites?.get(ref)
    if (!sites || !writes && ast.reassigned.has(ref) || writes?.length>16) return
    // Direct assignments after this use are harmless. A nested write,
    // destructuring, update or chained assignment invalidates the proof.
    let branch
    for (const ident of writes ?? []) {
      const lhs=outer(ident), assignment=lhs.parent
      if (!ts.isBinaryExpression(assignment) || assignment.left!==lhs || assignment.operatorToken.kind!==K.EqualsToken ||
          !ts.isExpressionStatement(assignment.parent) || ident.pos<d.end) return
      const statement=assignment.parent
      if (statement.parent===body) {
        if (statement.end<=use.getStart()) choices=[assignment.right]
        continue
      }
      // A single top-level if can replace one or both alternatives.
      let arm=statement
      if (ts.isBlock(arm.parent) && arm.parent.statements.length===1) arm=arm.parent
      const test=arm.parent
      if (!ts.isIfStatement(test) || test.parent!==body || test.end>use.getStart() || branch && test!==branch) return
      const truth=unwrap(test.expression).kind
      if (truth===K.TrueKeyword || truth===K.FalseKeyword) {
        if ((truth===K.TrueKeyword)===(arm===test.thenStatement)) choices=[assignment.right]
      } else if (branch===test) choices=[choices.at(-1),assignment.right]
      else choices.push(assignment.right)
      branch=test
    }
    // A direct operation needs a single operand. Multiple returned
    // paths remain separate result rows without a stable formal proof.
    if (!result && choices.length!==1) return
    return choices.map(source=>{
      const value=source===d ? {owner:from,index:parameters(owner).indexOf(d)} : payload(source)
      if (!value || value.declared || value.registry || result && value.result) return
      if (value.result) producers.set(expr,source)
      return projectPath(path,value)
    })
  }
  return {
    results:(node,site,from)=>options(node,site,from,true),
    operand:(arg,call,from)=>payload(arg) ?? options(arg,call,from)?.[0],
    source:node=>producers.get(node) ?? node
  }
}
