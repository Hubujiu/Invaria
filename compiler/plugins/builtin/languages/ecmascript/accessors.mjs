import {hash} from '../../../../core/util.mjs'

// Member evaluation can invoke a getter or setter without a CallExpression.
// Only follow a lexical receiver. Type annotations and an identical property
// name on an unrelated object cannot supply a candidate.
export function propertyDispatch(ts,ast,{classes,fields,declarations,flag,flow,location}) {
  const {member,unwrap,outer,write,literal} = ast
  const K = ts.SyntaxKind, classesByMember = new Map()
  const stat = d=>!!d.modifiers?.some(m=>m.kind===K.StaticKeyword)
  const key = (n,priv=false)=>typeof n==='string' || typeof n==='number' ?
    (priv ? 'private:' : 'public:')+n : undefined
  const property = n=>ts.isPropertyAccessExpression(n) ? key(n.name.text,ts.isPrivateIdentifier(n.name)) :
    key(literal(n.argumentExpression))
  for (const cls of classes) {
    if (!cls.members.some(m=>ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m))) continue
    const sets = [new Map(),new Map()]
    classesByMember.set(cls,sets)
    for (const m of cls.members) if (m.name) {
      const k = ts.isComputedPropertyName(m.name) ? key(literal(m.name.expression)) :
        key(m.name.text,ts.isPrivateIdentifier(m.name))
      if (!k) continue
      const table = sets[Number(stat(m))]
      if (!table.has(k)) table.set(k,{})
      const entry = table.get(k)
      const role = ts.isGetAccessorDeclaration(m) ? 'get':ts.isSetAccessorDeclaration(m) ? 'set':null
      if (!role || entry[role] || !m.body || ts.getDecorators(m)?.length || ts.getDecorators(cls)?.length)
        entry.ambiguous = true
      if (role) entry[role] = m
    }
  }
  if (!classesByMember.size) return
  function owner(object) {
    const self = fields.receiver(object)
    return self ? [self.parent,stat(self)] : [fields.localClass(object),true]
  }
  ast.writes.each((target,name,assignment)=>{
    const node = unwrap(target), prototype = member(node) && property(node)==='public:prototype'
    if (assignment && !prototype) return // An ordinary assignment may invoke the setter.
    const [cls,isStatic] = prototype ? [fields.localClass(node.expression),false] : owner(node)
    const table = classesByMember.get(cls)?.[Number(isStatic)]
    if (!table) return
    for (const [k,entry] of table) if (k.startsWith('public:') &&
        (name===undefined || name==='__proto__' || key(name)===k)) entry.ambiguous = true
  })
  return (n,from)=>{
    if (!member(n) || ts.isPartOfTypeNode(n)) return
    const [cls,isStatic] = owner(n.expression)
    const table = classesByMember.get(cls)?.[Number(isStatic)]
    if (!table) return
    const action = write(outer(n))
    if (action?.method==='delete') return
    const getter = !action || !['=','of','in'].includes(action.method)
    const setter = !!action
    const k = property(n), entry = table.get(k)
    if (k && (!entry || !entry.get && !entry.set)) return
    if (!k && ![...table.values()].some(v=>v.get || v.set)) return
    function observe(node,role) {
      const reading = role==='get'
      const subject = {kind:'call',effectBound:'may-call',propertyOperation:reading?'read':'write'}
      flag(node,'dynamic-dispatch',from,'Property evaluation can invoke a '+(reading?'getter':'setter'),
        {code:reading?'ACCESSOR_GET':'ACCESSOR_SET',subject})
      const id = !entry?.ambiguous && declarations.get(entry?.[role])?.id
      if (!id) return
      const target = declarations.get(cls)
      const guards = !isStatic && target?.kind==='type' && k.startsWith('public:') && k.slice(7).trim() ?
        [{owner:target.id,members:[k.slice(7)]}] : undefined
      const site = {...location(node),from,...(guards && {guards})}
      flow.rows.push({...site,kind:'invoke',expressionHash:hash(node.getText().slice(0,360)),value:{symbol:id,declared:true}})
      if (!reading && action.method==='=' && ts.isBinaryExpression(node)) {
        const input = flow.value(node.right)
        if (input) flow.rows.push({...site,kind:'argument',index:0,to:id,declared:true,value:input})
      }
    }
    // A compound update has two independent calls. An accepted getter
    // must not close the setter (and vice versa).
    if (getter) observe(n,'get')
    if (setter) observe(action.site,'set')
  }
}
