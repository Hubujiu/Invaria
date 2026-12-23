import { hash } from '../../../../core/util.mjs'
import { bindingWrites } from './binding-writes.mjs'

// Include the parsed tree shape (not just a token stream). In particular,
// "return\nx" and "return x" have the same tokens and different ASTs.
// Token text is length-delimited by JSON, so operators, template raw text,
// regular expressions and whitespace inside literals remain significant.
export function fingerprint(ts,source,declarations,bindings,ast,fields,deferred) {
  const {symbol,literal,fn,overloads}=ast
  const {sites,parts,possible,evidence}=bindingWrites(ts,ast,source,declarations,bindings), changes=[]
  const scopes = {}, dependencies = {}, tokens = []
  const signatures = new WeakMap()
  const keys = new Map()
  for (const byMember of fields?.bindingInputs.values() ?? [])
    for (const refs of byMember.values()) for (const node of refs) keys.set(node,undefined)
  const module = source.fileName+'#<module>'
  function visit(node,owner,slot,write) {
    if (ts.isJSDoc(node)) return
    // Formatting can add statement terminators. Keep the separators in a
    // for-header: moving an expression across one changes when it executes.
    // Empty statements and omitted array elements have their own AST nodes.
    if (node.kind===ts.SyntaxKind.SemicolonToken && !ts.isForStatement(node.parent)) return
    const outer = owner, phase = deferred?.get(node)
    if (phase) {
      owner = phase
      const generator = declarations.get(node.parent)
      if (generator) (dependencies[phase] ??= new Set()).add(generator.id)
      else if (slot) (dependencies[phase] ??= new Set()).add(slot)
    }
    const id = declarations.get(node)?.id ?? (node===source ? module : undefined)
    if (id) for (const ctor of fields?.constructors.get(node) ?? []) {
      const target = typeof ctor==='string' ? ctor : declarations.get(ctor)?.id
      if (target) (dependencies[id] ??= new Set()).add(target)
    }
    const field = fields?.scopes.get(node)
    if (field) {
      slot = field.id
      if (field.peers) for (const peer of field.peers) if (peer!==slot)
        (dependencies[slot] ??= new Set()).add(peer)
      if (field.parent) (dependencies[slot] ??= new Set()).add(field.parent)
      for (const ancestor of field.lineage ?? []) {
        const target = typeof ancestor==='string' ? ancestor : declarations.get(ancestor)?.id ?? module
        const inputs = dependencies[slot] ??= new Set()
        inputs.add(target)
      }
      const constructor = declarations.get(field.ctor)
      if (constructor) (dependencies[slot] ??= new Set()).add(constructor.id)
    }
    const start = tokens.length
    // Include the verified adjacent overloads in the implementation's
    // digest without turning those declarations into executable symbols.
    const implementation = overloads?.starts.get(node)
    if (implementation) signatures.set(implementation,start)
    if (id) owner = id
    const part=parts.get(node)
    if (part) {
      part.from=owner
      part.start=start
      write=part
    }
    tokens.push(node.kind)
    const children = node.getChildren(source)
    if (children.length) {
      for (const child of children) {
        if (node.kind===ts.SyntaxKind.SyntaxList && child===children.at(-1) && child.kind===ts.SyntaxKind.CommaToken) continue
        visit(child,fn(node) && ts.isComputedPropertyName(child) ? outer : owner,slot,write)
      }
    } else if (node.kind!==ts.SyntaxKind.EndOfFileToken && node.kind!==ts.SyntaxKind.SyntaxList) {
      const raw = ts.isJsxText(node) ? node.getFullText(source) : node.getText(source)
      tokens.push(ts.isStringLiteral(node) && raw[0]===raw.at(-1) ? raw.slice(1,-1) : raw)
      if (ts.isIdentifier(node)) {
        const ref = symbol(node), binding = bindings.get(ref)
        const declaration = ref?.valueDeclaration
        const local = declarations.get(declaration) ?? declarations.get(declaration?.initializer)
        let target = local?.id ?? binding?.target
        if (binding?.namespace && node.parent.expression===node) {
          const name = ts.isPropertyAccessExpression(node.parent) ? node.parent.name.text :
            ts.isElementAccessExpression(node.parent) ? literal(node.parent.argumentExpression) : null
          if (typeof name==='string' && binding.targetFile) target = binding.targetFile+'#'+name
        }
        // An imported constant need not generate a call, reference or access.
        // Track the import identity even for unresolved external packages.
        if (!target && binding?.module) target = 'import:'+binding.module+'#'+binding.imported
        if (target && keys.has(node)) keys.set(node,target)
        if (target && target!==owner && write?.from===owner) write.inputs.add(target)
        if (target && target!==owner) (dependencies[owner] ??= new Set()).add(target)
        if (slot && target && target!==slot) (dependencies[slot] ??= new Set()).add(target)
      }
    }
    tokens.push(null)
    if (part) part.digest=hash(JSON.stringify(tokens.slice(start)))
    if (sites.has(node)) changes.push(node)
    if (id) scopes[id] = hash(JSON.stringify(tokens.slice(signatures.get(node) ?? start)))
    if (phase) scopes[phase] = hash(JSON.stringify([scopes[phase],tokens.slice(start)]))
    // A declaration without an initializer may acquire its initial value in
    // the constructor. Preserve both pieces and the original owner's inputs.
    if (field) scopes[slot] = hash(JSON.stringify([scopes[slot],field.kind,tokens.slice(start)]))
  }
  visit(source,module)
  const syntax = {scopes,dependencies:Object.fromEntries(Object.entries(dependencies).map(([id,refs])=>[id,[...refs].sort()]))}
  if (changes.length || Object.keys(possible).length) syntax.bindingWrites={
    ...(changes.length && {sites:changes.flatMap(node=>{
      const proof=evidence(node)
      return [...sites.get(node).values()].map(update=>({...proof,...update}))
    })}),...(Object.keys(possible).length && {possible})}
  // Only keys read by this constructor contribute to its guarded methods.
  // A different property or another initializer remains independent.
  for (const [ctor,byMember] of fields?.bindingInputs ?? []) {
    const from = declarations.get(ctor)?.id
    if (!from || declarations.get(ctor.parent)?.kind!=='type') continue
    for (const [name,method] of fields.methods(ctor.parent) ?? []) {
      const id = declarations.get(method)?.id
      if (!id || !dependencies[id]?.has(from)) continue
      const inputs = new Set()
      for (const member of [name,undefined]) for (const ref of byMember.get(member) ?? []) {
        const target = keys.get(ref)
        if (target && dependencies[from]?.has(target)) inputs.add(target)
      }
      if (inputs.size) (syntax.guardInputs ??= {})[id] = {from,inputs:[...inputs].sort()}
    }
  }
  return syntax
}
