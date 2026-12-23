import path from 'node:path'
import { createRequire } from 'node:module'
import { selections } from './projections.mjs'

// The host has no disk or ambient package fallback. Cross-file calls are
// linked from lexical imports after parsing, not from guessed runtime types.
const require = createRequire(import.meta.url)
export function program(files, virtualStubs) {
  const ts = require('typescript')
  const options = {
    target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.ESNext, allowJs:true,
    checkJs:true, jsx:ts.JsxEmit.Preserve, noLib:true, noEmit:true, strict:true,
    moduleDetection:ts.ModuleDetectionKind.Force, types:[]
  }
  const inputs = new Map(Object.entries(files))
  const stubs = new Map()
  for (const [key,code] of Object.entries(virtualStubs)) {
    const name = '__virtual__/' + stubs.size + '.d.ts'
    inputs.set(name,code)
    stubs.set(key,name)
  }
  const host = {
    fileExists:name => inputs.has(name), readFile:name => inputs.get(name),
    getCurrentDirectory:() => '', getDirectories:() => [], getCanonicalFileName:s => s,
    getDefaultLibFileName:() => '', getNewLine:() => '\n', useCaseSensitiveFileNames:() => true,
    getSourceFile(name, version) {
      if (inputs.has(name)) return ts.createSourceFile(name,inputs.get(name),version,true)
    },
    resolveModuleNames:names => names.map(name => stubs.has(name) ?
      { resolvedFileName:stubs.get(name),extension:ts.Extension.Dts } : undefined)
  }
  const program = ts.createProgram(Object.keys(files),options,host)
  return { ts, program, checker:program.getTypeChecker() }
}

export function importResolver(file, paths, options, extensions, dependencies) {
  return spec => {
    const bases = []
    if (/^\.\.?\//.test(spec)) bases.push(path.posix.join(path.posix.dirname(file),spec))
    else for (const [pattern,list] of Object.entries(options.paths ?? {})) {
      const [start,end] = pattern.split('*')
      if (end === undefined && spec !== start || !spec.startsWith(start) || !spec.endsWith(end ?? '')) continue
      for (const alias of list) bases.push(alias.replace('*',spec.slice(start.length,spec.length - (end?.length ?? 0))))
    }
    for (const base of bases) {
      const choices = [base]
      if (/\.m?js$/.test(base)) choices.push(base.replace(/\.m?js$/,base.endsWith('.mjs') ? '.mts' : '.ts'))
      else for (const ext of extensions) choices.push(base + ext,base + '/index' + ext)
      for (const candidate of choices) {
        dependencies.add(candidate)
        if (paths.has(candidate)) return candidate
      }
    }
  }
}
export function locations(ts,sf) {
  // Parse Unicode line separators as ECMAScript requires, but report physical
  // CR/LF lines like the snapshot reader, diff and browser source viewer.
  const physical = /[\u2028\u2029]/.test(sf.text) ? {text:sf.text.replace(/[\u2028\u2029]/g,' ')} : sf
  const position = offset => ts.getLineAndCharacterOfPosition(physical,offset)
  const location = node => {
    const { line,character } = position(node.getStart(sf))
    return { file:sf.fileName, line:line + 1, column:character + 1, end:position(node.end).line + 1 }
  }
  return {location,position}
}

// A TS overload group has exactly one runtime method. The checker also
// reports incompatible signatures as overload implementations, so check
// both the lexical group and diagnostics on the declarations themselves.
export function methodOverloads(ts,program,checker,source,classes) {
  const erased = new WeakSet(), invalid = new WeakSet(), starts = new WeakMap()
  const groups = {erased,invalid,starts}
  if (source.isDeclarationFile || ![ts.ScriptKind.TS,ts.ScriptKind.TSX].includes(source.scriptKind)) return groups
  const K = ts.SyntaxKind
  let errors
  function headerError(node) {
    errors ??= program.getSemanticDiagnostics(source).filter(d=>d.category===ts.DiagnosticCategory.Error &&
      d.start!==undefined).map(d=>d.start).sort((a,b)=>a-b)
    const start = node.getStart(source), end = node.body?.pos ?? node.end
    let left = 0, right = errors.length
    while (left<right) {
      const mid = (left+right)>>>1
      if (errors[mid]<start) left = mid+1
      else right = mid
    }
    return errors[left]<end
  }
  for (const cls of classes) {
    if (cls.flags & ts.NodeFlags.Ambient || ts.getDecorators(cls)?.length) continue
    for (const [index,m] of cls.members.entries()) {
      if (!ts.isMethodDeclaration(m) || !m.body) continue
      const prior = cls.members[index-1]
      if (!prior || !ts.isMethodDeclaration(prior) || prior.body) continue
      const ref = checker.getSymbolAtLocation(m.name), decls = ref?.declarations
      // A signature on the other side of a static/instance boundary can
      // have a separate symbol, with the error on the implementation.
      if (headerError(m)) { invalid.add(m); continue }
      if (!decls || decls.length<2 || decls.at(-1)!==m || ref.valueDeclaration!==decls[0] ||
          !checker.isImplementationOfOverload(m)) continue
      const first = index+1-decls.length
      if (!decls.every((d,i)=>d===cls.members[first+i] && ts.isMethodDeclaration(d) &&
          d.parent===cls && (d===m || !d.body) && checker.getSymbolAtLocation(d.name)===ref &&
          !(d.flags & ts.NodeFlags.Ambient) && !d.modifiers?.some(t=>[K.AbstractKeyword,K.DeclareKeyword].includes(t.kind)) &&
          !ts.getDecorators(d)?.length && !d.parameters.some(p=>ts.getDecorators(p)?.length) && !headerError(d))) continue
      for (const d of decls) if (d!==m) erased.add(d)
      starts.set(decls[0],m)
    }
  }
  return groups
}

export function syntax(ts,checker,source) {
  const unwrap = node => {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) node = node.expression
    return node
  }
  const outer = node => {
    while (ts.isOuterExpression(node.parent) && node.parent.expression===node) node = node.parent
    return node
  }
  const member = n => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)
  const symbol = n => {
    const ref = ts.isShorthandPropertyAssignment(n.parent) && n.parent.name===n ?
      checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n)
    // In JS a write such as Array.from = fn gives the unbound global an
    // assignment symbol. Treat this as a replacement. Keep any lexical
    // declaration, including a class with additional static assignments.
    if (ts.isIdentifier(n) && (ref?.flags & ts.SymbolFlags.Assignment) &&
        ref.declarations?.every(d=>ts.isIdentifier(d) ||
          member(d) && ts.isIdentifier(d.expression) && d.expression.text==='globalThis')) return
    return ref
  }
  const constant = n => ts.isVariableDeclaration(n) && !!(n.parent.flags & ts.NodeFlags.Const)
  const fn = n => ts.isFunctionLike(n) && !!n.body
  // The assignment target is the binding, not an identifier used to
  // compute its receiver, key or default. TypeScript follows patterns,
  // updates and loop headers. Also peel erased outer type assertions.
  const reassigned = new Set(), mutations = [], globals = new Set()
  // Preserve the lexical root through const and destructured aliases.
  // A root alone never proves an operation. Each consumer must match the
  // full path and a separate replacement check can withdraw the evidence.
  const select = selections(ts,{constant,member,reassigned,symbol,unwrap,literal,mutations},true)
  function nativePath(node) {
    const ref = select.source(node,n=>ts.isIdentifier(n) && !symbol(n)?.declarations?.length && n.text)
    if (!ref) return
    const {direct,path:parts} = ref
    return direct==='globalThis' && parts.length ? parts : [direct,...parts]
  }
  const mutators = new Map()
  function redeclare(name) {
    if (ts.isIdentifier(name)) {
      const ref = checker.resolveName(name.text,name,ts.SymbolFlags.Value,false)
      if (ref && (ref!==symbol(name) || ref.declarations?.length>1)) reassigned.add(ref)
    } else for (const part of name.elements) if (ts.isBindingElement(part)) redeclare(part.name)
  }
  walk(source,n=>{
    if (ts.isIdentifier(n) && ts.isAssignmentTarget(outer(n))) {
      const ref = symbol(n)
      if (ref) reassigned.add(ref)
      else globals.add(n.text)
    } else if (member(n) && (ts.isAssignmentTarget(outer(n)) || ts.isDeleteExpression(outer(n).parent))) {
      mutations.push(n)
    } else if (ts.isCallExpression(n) && n.arguments.length) {
      const called = nativePath(n.expression)
      if (called?.length===2 && (
          called[0]==='Object' && ['defineProperty','setPrototypeOf','assign','defineProperties'].includes(called[1]) ||
          called[0]==='Reflect' && ['defineProperty','setPrototypeOf','set','deleteProperty'].includes(called[1]))) {
        mutations.push(n)
        mutators.set(n,called)
      }
    } else if (ts.isFunctionDeclaration(n) && n.name && n.body) {
      const ref = symbol(n.name)
      if (ref?.declarations?.filter(fn).length>1) reassigned.add(ref)
    } else if (ts.isVariableDeclaration(n) && ts.isVariableDeclarationList(n.parent) &&
        !(n.parent.flags & ts.NodeFlags.BlockScoped) &&
        (n.initializer || ts.isForOfStatement(n.parent.parent) || ts.isForInStatement(n.parent.parent))) {
      // A var initializer can write an existing parameter or function.
      redeclare(n.name)
    }
  })
  function write(node) {
    const p = node.parent, K = ts.SyntaxKind
    if (ts.isBinaryExpression(p) && p.left===node && ts.isAssignmentOperator(p.operatorToken.kind))
      return {site:p,method:p.operatorToken.getText(),previous:p.operatorToken.kind!==K.EqualsToken}
    if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) &&
        [K.PlusPlusToken,K.MinusMinusToken].includes(p.operator)) return {site:p,method:ts.tokenToString(p.operator),previous:true}
    if (ts.isDeleteExpression(p)) return {site:p,method:'delete'}
    if (ts.isAssignmentTarget(node))
      return {site:node,method:ts.isForOfStatement(p) ? 'of' : ts.isForInStatement(p) ? 'in' : '='}
  }
  function literal(node,seen = new Set()) {
    if (!node || seen.has(node) || seen.size > 12) return
    seen.add(node)
    const n = unwrap(node)
    if (ts.isStringLiteralLike(n)) return n.text
    if (ts.isNumericLiteral(n)) return Number(n.text)
    if (ts.isIdentifier(n)) {
      const ref = symbol(n), d = ref?.valueDeclaration
      if (d && constant(d) && !reassigned.has(ref)) return literal(d.initializer,seen)
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = literal(n.left,seen), right = literal(n.right,seen)
      if (typeof left === 'string' && typeof right === 'string') return left + right
    }
  }
  function walk(n,fn) {
    fn(n)
    ts.forEachChild(n,child => { walk(child,fn) })
  }
  // The JS checker counts static property assignments as additional
  // declarations of a class. They do not rebind the constructor. Recognize
  // only named writes with a demonstrably distinct prototype surface.
  function singleClass(ref) {
    const decl = ref?.valueDeclaration
    if (!decl || !ts.isClassDeclaration(decl) || reassigned.has(ref) || !ref.declarations?.includes(decl)) return
    for (const site of ref.declarations) {
      if (site===decl) continue
      if (!ts.isIdentifier(site)) return
      const p = site.parent
      let name
      if (member(p) && p.expression===site && ts.isAssignmentTarget(outer(p)))
        name = ts.isPropertyAccessExpression(p) ? p.name.text : literal(p.argumentExpression)
      else if (ts.isCallExpression(p) && p.arguments[0]===site && ts.isPropertyAccessExpression(p.expression) &&
          p.expression.name.text==='defineProperty' && ts.isIdentifier(p.expression.expression) &&
          p.expression.expression.text==='Object' && !symbol(p.expression.expression)?.declarations?.length &&
          !globals.has('Object')) name = literal(p.arguments[1])
      if (typeof name!=='string' || name==='prototype' || name==='__proto__') return
    }
    return decl
  }
  return { unwrap,outer,symbol,member,constant,fn,literal,walk,reassigned,globals,mutations,write,singleClass,nativePath,mutators }
}
