import path from 'node:path'
import { createRequire } from 'node:module'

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
export function syntax(ts,checker) {
  const unwrap = node => {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) node = node.expression
    return node
  }
  const symbol = n => ts.isShorthandPropertyAssignment(n.parent) ?
    checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n)
  const member = n => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)
  const constant = n => ts.isVariableDeclaration(n) && !!(n.parent.flags & ts.NodeFlags.Const)
  const fn = n => ts.isFunctionLike(n) && !!n.body
  function literal(node,seen = new Set()) {
    if (!node || seen.has(node) || seen.size > 12) return
    seen.add(node)
    const n = unwrap(node)
    if (ts.isStringLiteralLike(n)) return n.text
    if (ts.isNumericLiteral(n)) return Number(n.text)
    if (ts.isIdentifier(n)) {
      const d = symbol(n)?.valueDeclaration
      if (d && constant(d)) return literal(d.initializer,seen)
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
  return { unwrap,symbol,member,constant,fn,literal,walk }
}
