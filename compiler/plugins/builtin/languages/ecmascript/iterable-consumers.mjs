// The first argument supplies the iterable. A mapper, thisArg or promise
// settlement callback is never another iterator input.
const methods = new Map([
  ['Array',['from','fromAsync']],
  ['Object',['fromEntries']],
  ['Promise',['all','allSettled','any','race']],
  ['Set',[]],['Map',[]]
])
export const staticConsumer = name=>!!methods.get(name)?.length

export function iterableConsumers(ts,ast,{source,location,enclosing,registrations}) {
  const {unwrap,constant,member,symbol,reassigned,writes,nativePath} = ast
  function invalidMapper(node,depth=0) {
    const n = unwrap(node)
    if (ts.isIdentifier(n) && depth<12) {
      const ref = symbol(n), d = ref?.valueDeclaration
      if (d && constant(d) && d.initializer && ts.isIdentifier(d.name) &&
          !reassigned.has(ref) && d.end<=n.pos) return invalidMapper(d.initializer,depth+1)
    }
    return ts.isLiteralExpression(n) || ts.isObjectLiteralExpression(n) || ts.isArrayLiteralExpression(n) ||
      [ts.SyntaxKind.TrueKeyword,ts.SyntaxKind.FalseKeyword,ts.SyntaxKind.NullKeyword].includes(n.kind)
  }
  // A replacement can live in a different module. Keep a static member
  // distinct from its prototype counterpart and from other constructors.
  const seen = new Set()
  function replace(site,root,name) {
    if (!methods.has(root) || name!==undefined && !methods.get(root).includes(name)) return
    const row = {...location(site),from:enclosing(site),kind:'replace',value:{protocol:'builtin:'+root},
      ...(name && {key:name})}
    const id = JSON.stringify(row)
    if (!seen.has(id)) { seen.add(id); registrations.push(row) }
  }
  writes.each((node,name,assignment,receiver)=>{
    const path = nativePath(node)
    if (path?.length!==1) return
    const site = assignment ?? receiver
    if (path[0]==='globalThis') {
      if (name===undefined) for (const root of methods.keys()) replace(site,root)
      else replace(site,name)
    } else replace(site,path[0],name)
  },true)
  for (const name of ast.globals) replace(source,name)

  return n=>{
    if (!n.arguments?.length) return
    const path = nativePath(n.expression)
    if (!path || path.length>2) return
    const [root,method] = path
    if (ts.isNewExpression(n)) {
      if (method || !['Set','Map'].includes(root)) return
    } else {
      if (!methods.get(root)?.includes(method)) return
      // A detached Promise combinator cannot use its required constructor.
      if (root==='Promise' && !member(unwrap(n.expression))) return
      if (root==='Array' && n.arguments.length>1 && invalidMapper(n.arguments[1])) return
    }
    return {iterator:n.arguments[0],syncOnly:method!=='fromAsync',
      consumerProtocol:{protocol:'builtin:'+root,member:method ?? 'new'}}
  }
}
