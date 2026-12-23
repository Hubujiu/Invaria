import { posix, win32 } from 'node:path'

// Only Node exports taking a path have a location argument. In particular
// read(), write(), fstat(), etc. operate on descriptors, not paths.
const specs = new Set(['fs','fs/promises','path','path/posix','path/win32'])
const methods = new Map()
function paths(names,effects,arity=1,modules=['fs','fs/promises','sync']) {
  for (const name of names) for (const variant of modules) {
    const sync = variant==='sync'
    const key = (sync ? 'fs' : variant)+'.'+name+(sync?'Sync':'')
    methods.set(key,{effects,arity})
  }
}
paths(['readFile','access','stat','lstat','readlink','realpath'],['read'])
paths(['exists'],['read'],1,['fs','sync'])
paths(['createReadStream','openAsBlob'],['read'],1,['fs'])
paths(['createWriteStream'],['write'],1,['fs'])
paths(['writeFile','appendFile','chmod'],['write'],2)
paths(['chown','lchown','utimes','lutimes'],['write'],3)
paths(['truncate','unlink','rm'],['write'])
paths(['readdir','opendir'],['read-directory'])
paths(['mkdir','rmdir'],['write-directory'])
paths(['rename'],['write','write'],2)
paths(['copyFile','cp'],['read','write'],2)

// Resolve only actual imports and unshadowed require calls. Follow immutable
// aliases, including destructuring, without relying on a local identifier's
// spelling. A package mapped to a project file is not a Node binding.
export function filesystem(ts,ast,bindings,resolve,location) {
  const {symbol,constant,member,unwrap,literal,reassigned,writes} = ast
  const changed = new Map()
  function root(spec) {
    const name = spec?.replace(/^node:/,'')
    if (specs.has(name) && !resolve(spec)) return {name}
  }
  function select(base,key) {
    if (!base || base.method || typeof key!=='string') return
    const keys = changed.get(base.name)
    if (keys && (keys.has(key) || keys.has(undefined))) return
    if (base.name==='fs' && key==='promises') return {name:'fs/promises'}
    if (base.name.startsWith('path') && ['posix','win32'].includes(key)) return {name:'path/'+key}
    if (base.namespace && key==='default') return {name:base.name}
    return {name:base.name,method:key}
  }
  function binding(node,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node)
    if (member(n)) return select(binding(n.expression,depth+1),
      ts.isPropertyAccessExpression(n) ? n.name.text : literal(n.argumentExpression))
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression)
      if (ts.isIdentifier(callee) && callee.text==='require' && !ast.globals.has('require') &&
          !symbol(callee)?.declarations?.length && !reassigned.has(symbol(callee)) &&
          n.arguments.length===1 && ts.isStringLiteralLike(n.arguments[0]))
        return root(n.arguments[0].text)
      return
    }
    if (!ts.isIdentifier(n)) return
    const ref = symbol(n)
    if (ref?.declarations?.length!==1 || reassigned.has(ref)) return
    const [d] = ref.declarations
    if (constant(d) && ts.isIdentifier(d.name)) return binding(d.initializer,depth+1)
    if (ts.isBindingElement(d) && !d.dotDotDotToken && !d.initializer && ts.isObjectBindingPattern(d.parent)) {
      const decl = d.parent.parent, key = d.propertyName ?? d.name
      if (constant(decl)) return select(binding(decl.initializer,depth+1),
        ts.isComputedPropertyName(key) ? literal(key.expression) : key.text)
      return
    }
    if (ts.isImportEqualsDeclaration(d) && !d.isTypeOnly && ts.isExternalModuleReference(d.moduleReference))
      return root(d.moduleReference.expression?.text)
    const entry = bindings.get(ref)
    if (!entry?.module || entry.targetFile) return
    const base = root(entry.module)
    if (!base) return
    if (entry.namespace) return {...base,namespace:true}
    return entry.imported==='default' ? base : select(base,entry.imported)
  }
  writes.each((receiver,key)=>{
    const base = binding(receiver)
    if (!base || base.method) return
    if (!changed.has(base.name)) changed.set(base.name,new Set())
    changed.get(base.name).add(key==='__proto__' ? undefined : key)
  },true)
  // join concatenates components. resolve discards everything to the left
  // of the last absolute component. Never evaluate the resulting path.
  function absolute(node,flavor,depth) {
    if (!node || depth>12) return false
    const n = unwrap(node), value = literal(n)
    if (typeof value==='string') return flavor.isAbsolute(value)
    if (ts.isIdentifier(n)) {
      const ref = symbol(n), d = ref?.valueDeclaration
      if (d && constant(d) && !reassigned.has(ref)) return absolute(d.initializer,flavor,depth+1)
    }
    if (ts.isCallExpression(n)) {
      const inner = derived(n,depth+1)
      return inner?.flavor===flavor && (inner.resolved || absolute(inner.base,flavor,depth+1))
    }
    return false
  }
  function derived(call,depth=0) {
    if (depth>12) return
    const ref = binding(call.expression)
    if (!ref?.name.startsWith('path') || !['join','resolve'].includes(ref.method) ||
        !call.arguments.length || call.arguments.some(ts.isSpreadElement)) return
    const flavor = ref.name==='path/win32' ? win32 : posix
    const args = call.arguments.filter(arg=>literal(arg)!=='')
    const resolved = ref.method==='resolve'
    let index = 0
    if (resolved) for (let i=args.length-1;i>0;i--) {
      if (absolute(args[i],flavor,depth+1)) { index = i; break }
    }
    // A named override supplies its own identity. For a bare absolute
    // literal retain only the negative evidence against the former root,
    // including when this expression is forwarded into a shared helper.
    if (index && ts.isStringLiteralLike(unwrap(args[index])))
      return {base:args[0],directory:true,flavor,resolved,relation:'reset'}
    return {base:args[index] ?? call.arguments[0],directory:index+1<args.length,flavor,resolved,
      relation:suffix(args.slice(index+1))}
  }
  function suffix(parts) {
    if (!parts.length) return
    let depth=0
    for (const part of parts) {
      const text=literal(part)
      if (typeof text!=='string' || /[\\:\0]/.test(text)) return 'derived'
      for (const segment of text.split('/')) {
        if (!segment || segment==='.') continue
        if (segment==='..') {
          if (--depth<0) return 'outside'
        } else depth++
      }
    }
    return depth ? 'child' : 'derived'
  }
  // A numeric descriptor can be accepted in the same argument position
  // as a path. Do not turn it into a named location when it is forwarded.
  function descriptor(node,depth=0) {
    if (!node || depth>12) return false
    const n = unwrap(node)
    if (ts.isNumericLiteral(n)) return true
    if (ts.isIdentifier(n)) {
      const ref = symbol(n), d = ref?.valueDeclaration
      return d?.type?.kind===ts.SyntaxKind.NumberKeyword ||
        !!(d && constant(d) && !reassigned.has(ref) && descriptor(d.initializer,depth+1))
    }
    if (ts.isCallExpression(n)) {
      const ref = binding(n.expression)
      return ref?.name==='fs' && ref.method==='openSync'
    }
    return false
  }
  // A stream opened with a descriptor ignores its path argument. A later
  // spread or reassignment can overwrite fd, so only trust the last key.
  function streamDescriptor(node,depth=0) {
    if (!node || depth>12) return false
    const n = unwrap(node)
    if (ts.isIdentifier(n)) {
      const ref = symbol(n), d = ref?.valueDeclaration
      return d && constant(d) && !reassigned.has(ref) && !writes.replaced(writes.lexical(n),'fd') &&
        streamDescriptor(d.initializer,depth+1)
    }
    if (!ts.isObjectLiteralExpression(n)) return false
    for (let i=n.properties.length-1;i>=0;i--) {
      const p = n.properties[i]
      if (!p.name) return false
      const key = ts.isComputedPropertyName(p.name) ? literal(p.name.expression) : p.name.text
      if (key===undefined) return false
      if (key==='fd') return descriptor(ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer)
    }
    return false
  }
  function unnamedPath(n,multiple) {
    const path = ts.isCallExpression(n) && derived(n)
    if (path?.relation==='reset' || typeof literal(path?.base ?? n)==='string') return true
    // Recording either endpoint suppresses the generic call boundary.
    // Keep the other endpoint open even if its value was reassigned or
    // selected at runtime. It cannot borrow the first endpoint's identity.
    if (!multiple || descriptor(n) || ts.isVoidExpression(n) || ts.isBigIntLiteral(n) ||
        ts.isArrayLiteralExpression(n) || ts.isFunctionLike(n) ||
        [ts.SyntaxKind.NullKeyword,ts.SyntaxKind.TrueKeyword,ts.SyntaxKind.FalseKeyword].includes(n.kind)) return false
    return !ts.isIdentifier(n) || n.text!=='undefined' || !!symbol(n)?.declarations?.length
  }
  function recursive(options,shallow,deep) {
    if (!options) return shallow
    const n=unwrap(options)
    if (ts.isFunctionLike(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) return shallow
    if (!ts.isObjectLiteralExpression(n)) return 'unknown'
    let result=shallow
    for (const p of n.properties) {
      if (!ts.isPropertyAssignment(p) || ts.isComputedPropertyName(p.name) || p.name.text==='__proto__')
        return 'unknown'
      if (p.name.text!=='recursive') continue
      const kind=unwrap(p.initializer).kind
      result=kind===ts.SyntaxKind.TrueKeyword ? deep : kind===ts.SyntaxKind.FalseKeyword ? shallow : 'unknown'
    }
    return result
  }
  function operand(method,args,index,multiple) {
    const api=method.replace(/Sync$/,'')
    let object='path', action='node'
    if (['writeFile','readFile','appendFile','createReadStream','createWriteStream',
      'openAsBlob','truncate','copyFile'].includes(api)) {
      object='file'
      action='contents'
    } else if (['mkdir','rmdir','readdir','opendir'].includes(api)) {
      object='directory'
      action=recursive(args[1],['readdir','opendir'].includes(api)?'entries':'node',
        api==='mkdir'?'ancestors':'subtree')
    } else if (api==='cp') action=recursive(args[2],'contents','subtree')
    else if (api==='rm') action=recursive(args[1],'node','subtree')
    else if (api==='unlink') object='file'
    return {object,action,...(multiple && {role:index?'destination':'source'})}
  }
  function observe(call,pathValue,emit) {
    const ref = binding(call.expression)
    if (!ref?.method) return
    const spec = methods.get(ref.name+'.'+ref.method)
    if (!spec || call.arguments.length<spec.arity || call.arguments.slice(0,spec.arity).some(ts.isSpreadElement)) return
    if (['createReadStream','createWriteStream'].includes(ref.method) && streamDescriptor(call.arguments[1])) return
    let found = false
    for (const [index,effect] of spec.effects.entries()) {
      const arg = call.arguments[index], n = unwrap(arg)
      const value = pathValue(arg)
      if (!value && !unnamedPath(n,spec.effects.length>1)) continue
      const [kind,domain] = effect.split('-')
      emit(value ?? {literal:true},{kind,method:ref.method,certainty:'open',expression:call.getText().slice(0,360),
        operand:operand(ref.method,call.arguments,index,spec.effects.length>1),
        ...(['rename','renameSync'].includes(ref.method) && {transfersEntry:true}),
        resourceKind:domain ?? 'file',argumentSite:location(arg)},n)
      found = true
    }
    return found
  }
  return {derived,descriptor,observe}
}
