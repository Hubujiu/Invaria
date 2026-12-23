// The first argument supplies the iterable. A mapper, thisArg or promise
// settlement callback is never another iterator input.
const methods = new Map([
  ['Array',['from','fromAsync']],
  ['Object',['fromEntries']],
  ['Promise',['all','allSettled','any','race']],
  ['Set',[]],['Map',[]]
])

export function iterableConsumers(ts,ast,{source,location,enclosing,registrations}) {
  const {unwrap,constant,member,literal,symbol,reassigned,writes} = ast
  const key = n=>ts.isPropertyAccessExpression(n) ? n.name.text : literal(n.argumentExpression)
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
  function select(base,name) {
    if (!base || base.method || typeof name!=='string') return
    if (base.root==='globalThis' && methods.has(name)) return {root:name}
    if (methods.get(base.root)?.includes(name)) return {root:base.root,method:name}
  }
  function origin(node,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node)
    if (member(n)) return select(origin(n.expression,depth+1),key(n))
    if (!ts.isIdentifier(n)) return
    const ref = symbol(n)
    if (!ref?.declarations?.length)
      return methods.has(n.text) || n.text==='globalThis' ? {root:n.text} : undefined
    const d = ref.valueDeclaration
    // The JS checker attaches expando identifiers to a binding element
    // when the alias is also the receiver of a later property assignment.
    if (!d || ref.declarations.some(site=>site!==d && !ts.isIdentifier(site)) ||
        reassigned.has(ref) || d.end>n.pos) return
    if (constant(d) && ts.isIdentifier(d.name)) return origin(d.initializer,depth+1)
    if (ts.isBindingElement(d) && !d.dotDotDotToken && !d.initializer &&
        ts.isObjectBindingPattern(d.parent) && constant(d.parent.parent)) {
      const prop = d.propertyName ?? d.name
      const name = ts.isComputedPropertyName(prop) ? literal(prop.expression) : prop.text
      return select(origin(d.parent.parent.initializer,depth+1),name)
    }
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
    const ref = origin(node)
    if (!ref || ref.method) return
    const site = assignment ?? receiver
    if (ref.root==='globalThis') {
      if (name===undefined) for (const root of methods.keys()) replace(site,root)
      else replace(site,name)
    } else replace(site,ref.root,name)
  },true)
  for (const name of ast.globals) replace(source,name)

  return n=>{
    if (!n.arguments?.length) return
    const owner = origin(n.expression)
    if (!owner) return
    const {root,method} = owner
    if (ts.isNewExpression(n)) {
      if (method || !['Set','Map'].includes(root)) return
    } else {
      if (!method) return
      // A detached Promise combinator cannot use its required constructor.
      if (root==='Promise' && !member(unwrap(n.expression))) return
      if (root==='Array' && n.arguments.length>1 && invalidMapper(n.arguments[1])) return
    }
    return {iterator:n.arguments[0],syncOnly:method!=='fromAsync',
      consumerProtocol:{protocol:'builtin:'+root,member:method ?? 'new'}}
  }
}
