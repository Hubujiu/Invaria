import { createRequire } from 'node:module'
import path from 'node:path'
import { compare } from '../snapshot.mjs'
import { sqliteBindings, sqliteDeclaration, sqliteDefinitions } from './sqlite-js.mjs'
import { kyselyBindings, kyselyDeclarations, kyselyModules } from './kysely.mjs'
import { knexBindings, knexDeclaration, knexDefinitions } from './knex.mjs'
import { drizzleBindings, drizzleDeclarations, drizzleModules } from './drizzle.mjs'
import { commonJS } from './commonjs.mjs'
import { memberKeys, bindings } from './ecma-dispatch.mjs'
import { reviewClient } from './unbound-js.mjs'

const require = createRequire(import.meta.url)
let ts

// A closed, virtual source tree. No project tsconfig, plugins, ambient packages or disk imports.
function programFor(sources, profile) {
  ts ??= require('typescript')
  const options = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ['lib.es2022.d.ts'],
    types: [], allowJs: true, checkJs: true, strict: true, noEmit: true, allowImportingTsExtensions: true, skipLibCheck: true
  }
  const host = ts.createCompilerHost(options)
  if (profile?.paths) { options.baseUrl='.'; options.paths=profile.paths }
  const libs = path.dirname(ts.getDefaultLibFilePath(options))
  const directories = new Set(['.',''])
  for (const name of Object.keys(sources)) {
    for (let dir=path.posix.dirname(name); !directories.has(dir); dir=path.posix.dirname(dir))
      directories.add(dir)
  }
  const closed = {
    fileExists: name=>Object.hasOwn(sources,name),
    directoryExists: name=>directories.has(name),
    readFile: name=>Object.hasOwn(sources,name) ? sources[name] : undefined,
    getCurrentDirectory: ()=>''
  }
  function read(file) {
    if(file===sqliteDeclaration) return sqliteDefinitions
    if(file===knexDeclaration)return knexDefinitions
    if(drizzleDeclarations.has(file))return drizzleDeclarations.get(file)
    if(kyselyDeclarations.has(file))return kyselyDeclarations.get(file)
    if (path.dirname(file) === libs && /^lib\.[\w.]+\.d\.ts$/.test(path.basename(file)))
      return ts.sys.readFile(file)
    if (Object.hasOwn(sources, file)) return sources[file]
  }
  Object.assign(host, {
    getCurrentDirectory: () => '', getDirectories: () => [], directoryExists: closed.directoryExists,
    readFile: read, fileExists: file => read(file) !== undefined,
    getSourceFile(file, lang) {
      const text = read(file)
      if (text !== undefined) return ts.createSourceFile(file, text, lang, true)
    },
    resolveModuleNames(names, from) {
      return names.map(name => {
        if(name==='node:sqlite')return {resolvedFileName:sqliteDeclaration,extension:ts.Extension.Dts}
        if(name==='knex')return {resolvedFileName:knexDeclaration,extension:ts.Extension.Dts}
        if(drizzleModules.has(name))return {resolvedFileName:drizzleModules.get(name),extension:ts.Extension.Dts}
        if(kyselyModules.has(name))return {resolvedFileName:kyselyModules.get(name),extension:ts.Extension.Dts}
        if (!/^\.\.?\//.test(name)) {
          if (!profile?.paths || !Object.keys(profile.paths).some(pattern=>{
            if (!pattern.includes('*')) return pattern===name
            const [start,end]=pattern.split('*')
            return name.startsWith(start) && name.endsWith(end)
          })) return
          if (name.split('/').some(k=>k==='..'||k==='.'||k==='')) return
          const alias=ts.resolveModuleName(name,from,options,closed).resolvedModule
          if(alias && Object.hasOwn(sources,alias.resolvedFileName)) return alias
          return
        }
        const file = path.posix.join(path.posix.dirname(from), name)
        if (Object.hasOwn(sources, file)) return { resolvedFileName: file, extension: path.extname(file) }
        // Let the actual TS resolver handle extension substitution and index
        // files, but never let its host query disk, node_modules or plugins.
        const found = ts.resolveModuleName(name, from, options, closed).resolvedModule
        if (found && Object.hasOwn(sources,found.resolvedFileName)) return found
      })
    }
  })
  return ts.createProgram(Object.keys(sources), options, host)
}

function at(node) {
  const file = node.getSourceFile()
  const start = file.getLineAndCharacterOfPosition(node.getStart())
  return { file: file.fileName, line: start.line + 1, column: start.character + 1,
    end: file.getLineAndCharacterOfPosition(node.end).line + 1 }
}
const member = n => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)
const transparent = n => ts.isParenthesizedExpression(n) || ts.isAsExpression(n) ||
  ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n) || ts.isSatisfiesExpression(n)
function unwrap(n) {
  while (transparent(n)) n = n.expression
  return n
}
function outer(n) {
  while (transparent(n.parent)) n = n.parent
  return n
}
function walk(node, visit) {
  visit(node)
  ts.forEachChild(node, child => { walk(child, visit) })
}
const isConst = n => ts.isVariableDeclaration(n) && !!(n.parent.flags & ts.NodeFlags.Const)
const fn = n => ts.isFunctionLike(n) && n.body

export const ecmascript = {
  id: 'ecmascript', languages: ['TypeScript', 'JavaScript'], extensions: ['.ts', '.js', '.mjs', '.cjs', '.tsx', '.jsx', '.mts'],
  resolver:'TypeScript Program + TypeChecker + CommonJS + node:sqlite + Kysely + Knex + Drizzle', extract
}

function extract(sources, profile) {
  for (const file of Object.keys(sources)) {
    if (/\.d\.(?:ts|mts)$/.test(file)) throw Error('Declaration files are not executable sources: ' + file)
  }
  const program = programFor(sources, profile)
  const checker = program.getTypeChecker()
  const files = Object.keys(sources).map(file => program.getSourceFile(file))
  const symbols = [], calls = [], accesses = [], imports = [], problems = []
  const declarations = new Map(), entities = new Map(), namespaces = new Set(), exports = {}
  const functions=new Map(), references=[]
  const nonScalarMaps = new Set(), loads = []
  const primitive = t => t && (t.isUnion() ? t.types.every(primitive) :
    !!(t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike |
      ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike)))
  function unalias(sym) {
    return sym && (sym.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(sym) : sym
  }
  function symbol(node) {
    const sym = node.parent && ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node)
    return unalias(sym)
  }
  const {literal,methodName,prefix}=memberKeys(ts,{symbol,isConst,unwrap})
  function target(n) {
    n = unwrap(n)
    const resolved=common.resolved(n)
    if(resolved) return resolved
    if (ts.isElementAccessExpression(n) && methodName(n))
      return unalias(checker.getTypeAtLocation(n.expression).getProperty(methodName(n)))
    return symbol(n)
  }
  function problem(n, message, proof) {
    problems.push({ ...at(n), message, ...(proof && {proof}) })
  }
  for (const d of ts.getPreEmitDiagnostics(program)) {
    // Ordinary JS parameters need no type annotations. Keep strict checking
    // for TS and all other diagnostics, including unresolved module imports.
    if (d.code === 7006 && [ts.ScriptKind.JS, ts.ScriptKind.JSX].includes(d.file?.scriptKind)) continue
    const pos = d.file?.getLineAndCharacterOfPosition(d.start ?? 0)
    problems.push({ file: d.file?.fileName ?? 'src', line: (pos?.line ?? 0) + 1,
      column: (pos?.character ?? 0) + 1, message: 'TS' + d.code + ' ' + ts.flattenDiagnosticMessageText(d.messageText, '\n') })
  }

  // Use compiler symbols, never identifier spelling, as identities within the program.
  for (const file of files) {
    // Suppressed compiler errors can break the symbol evidence used by the gate.
    if (file.checkJsDirective?.enabled === false || file.commentDirectives?.length)
      problem(file, 'TypeScript error suppression is outside the checked subset')
    walk(file, n => {
      const variable = ts.isVariableDeclaration(n)
      if (!fn(n) && !variable) return
      if (variable && (!n.initializer || fn(n.initializer))) return
      const nameNode = n.name ?? (ts.isVariableDeclaration(n.parent) ? n.parent.name : undefined)
      const name = nameNode?.getText() ?? '<callback>'
      const sym = nameNode && symbol(nameNode)
      const pos = at(n)
      const top = ts.isSourceFile(n.parent) || (variable && ts.isSourceFile(n.parent.parent.parent)) ||
        (ts.isVariableDeclaration(n.parent) && ts.isSourceFile(n.parent.parent.parent.parent))
      const id = pos.file + '#' + name + (top && nameNode ? '' : '@' + pos.line + '.' + pos.column)
      const doc = sym ? ts.displayPartsToString(sym.getDocumentationComment(checker)) : ''
      const decl = { id, name, ...pos, kind: variable ? 'value' : 'function', doc }
      if (!variable && top && sym) {
        const flags=ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.WriteTypeArgumentsOfSignature |
          ts.TypeFormatFlags.UseFullyQualifiedType
        const signatures=checker.getTypeOfSymbolAtLocation(sym,file).getCallSignatures()
        if(signatures.length) {
          decl.signature=signatures.map(s=>checker.signatureToString(s,file,flags)).join('\n')
          decl.signatureKind='typed'
        }
      }
      if (variable && top && isConst(n) && ts.isNewExpression(unwrap(n.initializer))) {
        const init=unwrap(n.initializer)
        const ctor = symbol(init.expression)
        const type = checker.getTypeAtLocation(n.name)
        if (ctor?.name === 'Map' && ctor.declarations?.every(d => program.isSourceFileDefaultLibrary(d.getSourceFile())) &&
            type.symbol?.name === 'Map') {
          decl.kind = 'state'
          entities.set(sym, id)
          // Empty JavaScript maps have no initial type evidence. Resolve
          // primitive writes across the closed group before classifying get().
          const [,value]=checker.getTypeArguments(type)
          if(!primitive(value) && (init.arguments?.length || !(value?.flags & ts.TypeFlags.Any)))
            nonScalarMaps.add(id)
        }
      }
      declarations.set(n, id)
      if (!variable && sym) functions.set(sym,id)
      if (top || !variable) symbols.push(decl)
    })
  }
  const common=commonJS(ts,checker,files,{declarations,problem,walk,at,isConst,member,methodName,exports,imports})
  for (const file of files) {
    if(common.modules.has(file)) continue
    const module = symbol(file)
    if (!module) { problem(file, 'Expected an ES module'); continue }
    namespaces.add(module)
    for (const exp of checker.getExportsOfModule(module)) {
      const s = unalias(exp)
      const decl = s.valueDeclaration
      const id = declarations.get(decl) ?? declarations.get(decl?.initializer)
      if (id) exports[file.fileName + '#' + exp.name] = id
    }
  }
  // Bind immutable local aliases (also through namespace imports). Every other escape is uncertain.
  const aliases = []
  for (const file of files) walk(file, n => {
    if (isConst(n) && n.initializer && ts.isIdentifier(n.name)) aliases.push(n)
  })
  let changed = true
  while (changed) {
    changed = false
    for (const n of aliases) {
      const ref=target(n.initializer), key = symbol(n.name)
      for(const index of [entities,functions]) {
        const id=index.get(ref)
        if (id && key && !index.has(key)) { index.set(key,id); changed=true }
      }
    }
  }
  const dynamic=bindings(ts,files,{at,checker,program,symbol,target,walk,unwrap,outer,isConst,member,methodName,
    literal,declarations,functions,entities,namespaces,problem,common})
  const bindingRefs=[]
  function invocation(node,from,effect){
    calls.push({...at(node),from,...effect})
    dynamic.parameters?.observe(node,effect.to)
  }
  // Passing a writer as a value is a reference, not evidence of a direct call.
  // Keep it until L1 knows whether this function reaches a protected entity.
  function indirect(n,to,from) {
    const value=outer(n), parent=value.parent
    if ((ts.isCallExpression(parent) && parent.expression===value) ||
        (isConst(parent) && value===parent.initializer && ts.isIdentifier(parent.name) &&
          functions.get(symbol(parent.name))===to) ||
        ((ts.isJsxOpeningElement(parent)||ts.isJsxSelfClosingElement(parent)||ts.isJsxClosingElement(parent)) &&
          parent.tagName===value) || ts.isExportAssignment(parent)) return
    references.push({...at(n),from,to,context:'callback',container:to.slice(to.indexOf('#')+1)})
  }

  function scalar(n, depth=0) {
    if(!n || depth>48 || !primitive(checker.getTypeAtLocation(n))) return false
    const value=unwrap(n)
    if(value!==n && !primitive(checker.getTypeAtLocation(value))) return false
    if(ts.isIdentifier(value)) {
      const d=symbol(value)?.valueDeclaration
      if(d && isConst(d) && d.initializer) return scalar(d.initializer,depth+1)
    }
    return true
  }
  function recordAccess(n, binding, from) {
    const value = outer(n), parent = value.parent
    if (isConst(parent) && value === parent.initializer && ts.isIdentifier(parent.name)) return
    let kind = 'unknown', method, site = n
    if (member(parent) && parent.expression === value) {
      method = methodName(parent)
      const ref = outer(parent), call = ref.parent
      if (ts.isCallExpression(call) && call.expression === ref) {
        site = call
        if (['set', 'delete', 'clear'].includes(method)) kind = 'write'
        if (['get', 'has'].includes(method)) kind = 'read'
      } else if (method === 'size' && !ts.isWriteAccess(ref) && !ts.isDeleteExpression(call)) kind = 'read'
    }
    const proof=method && ts.isElementAccessExpression(parent) && !ts.isStringLiteralLike(parent.argumentExpression)
      ? {kind:'computed',detail:'Map.'+method} : undefined
    operation(site,binding,from,method,kind,site.arguments,proof)
  }
  function operation(site,binding,from,method,kind,args,proof) {
    const fact={ ...at(site), binding, kind, method: method ?? '?', from, ...(proof?{proof}:{}) }
    accesses.push(fact)
    if (method==='get' && kind==='read') loads.push(fact)
    if (method==='set' && kind==='write') {
      const value=args[1]
      if(args.some(ts.isSpreadElement) || !scalar(value)) {
        nonScalarMaps.add(binding)
        accesses.push({ ...at(site), binding, kind:'unknown', method:'mutable value', from })
      }
    }
    // Map.set returns the mutable receiver. A returned or forwarded result can
    // expose the store through a perfectly legal public function.
    if (kind === 'write' && method === 'set' && !ts.isExpressionStatement(outer(site).parent))
      accesses.push({ ...at(site), binding, kind: 'unknown', method: 'set result', from })
  }
  // A type annotation is not an escape. Check the receiver at the point
  // of use against declarations in the closed SDK, never by class spelling.
  function sdkReceiver(n,file,name) {
    if(!member(n))return
    const obj=unwrap(n.expression)
    // A cast can reveal a potential SDK use but cannot erase an earlier
    // receiver type, nor can it establish ownership of a connection.
    for(let e=n.expression;;e=e.expression) {
      const type=checker.getTypeAtLocation(e)
      const options=type.isUnionOrIntersection()?type.types:[type]
      if(options.some(t=>t.getSymbol()?.declarations?.some(d=>ts.isClassDeclaration(d) &&
        d.name?.text===name && d.getSourceFile().fileName===file)))return obj
      if(e===obj)return
    }
  }
  const sqlite=sqliteBindings(ts,files,{symbol,at,walk,problem,isConst,outer,unwrap,checker,program,member,methodName,literal,sdkReceiver})
  const inspectClient=reviewClient(ts,{at,walk,unwrap,member,methodName,literal,prefix,symbol,target,isConst,
    dynamic,checker,program,declarations,queries:sqlite.queries,
    modeled:file=>file===sqliteDeclaration||kyselyDeclarations.has(file)})
  const framework={symbol,at,walk,problem,isConst,outer,unwrap,literal,scalar,sqlite,sdkReceiver,paths:profile?.paths}
  const kysely=kyselyBindings(ts,files,framework)
  const builders={...framework,checker,member,methodName,dynamic}
  const knex=knexBindings(ts,files,builders)
  const drizzle=drizzleBindings(ts,files,builders)
  for (const file of files) {
    const nsUses = new Map()
    walk(file, n => {
      const lookup=dynamic.namespace(n)
      if(lookup) {
        if(!nsUses.has(lookup.ns))nsUses.set(lookup.ns,new Set())
        nsUses.get(lookup.ns).add(lookup.name)
      }
      if (!member(n) || !methodName(n)) return
      const ns = target(n.expression)
      if (!namespaces.has(ns)) return
      if (!nsUses.has(ns)) nsUses.set(ns, new Set())
      nsUses.get(ns).add(methodName(n))
    })
    function visit(n, from) {
      if(common.accepted.has(n) || common.namespace(n)) return
      if (fn(n)) {
        const to=declarations.get(n)
        const transaction=knex.callbacks.get(n)??drizzle.callbacks.get(n)
        if(transaction)calls.push({...transaction,from,to})
        else if (ts.isFunctionExpression(n) || ts.isArrowFunction(n)) indirect(n,to,from)
        from = to
      }
      if (ts.isImportDeclaration(n)&&(sqlite.accepted.has(n)||kysely.accepted.has(n)||knex.accepted.has(n)||drizzle.accepted.has(n)))return
      if(!drizzle.accepted.has(n))sqlite.inspect(n,from)
      kysely.inspect(n,from)
      knex.inspect(n,from)
      drizzle.inspect(n,from)
      const implicit=dynamic.implicit(n)
      if(implicit)for(const effect of implicit)calls.push({...at(n),from,...effect})
      dynamic.escape(n)
      if (ts.isImportDeclaration(n) || (ts.isExportDeclaration(n) && n.moduleSpecifier)) {
        const mod = symbol(n.moduleSpecifier)?.valueDeclaration
        if (!mod || !Object.hasOwn(sources, mod.fileName)) problem(n, 'Unresolved local module')
        else if(common.modules.has(mod)) problem(n,'ES imports of CommonJS require review')
        else {
          const clause = n.importClause ?? n.exportClause
          const named = clause?.namedBindings ?? clause
          const names = named?.elements?.filter(e => !e.isTypeOnly).map(e => (e.propertyName ?? e.name).text) ?? []
          const typeOnly = clause?.isTypeOnly || n.isTypeOnly
          const types = named?.elements?.filter(e => typeOnly || e.isTypeOnly).map(e => (e.propertyName ?? e.name).text) ?? []
          if (typeOnly || types.length) imports.push({...at(n),target:mod.fileName,
            names:types.length?types:['*'],typeOnly:true})
          if (named && ts.isNamespaceImport(named))
            names.push(...(nsUses.get(symbol(named.name)) ?? []))
          if (clause?.name) names.push('default')
          if (named?.elements?.length && !names.length) return // only type exports
          if (!typeOnly) imports.push({ ...at(n), target: mod.fileName,
            names: names.length ? names : ['*'] })
        }
        return
      }
      if (ts.isImportEqualsDeclaration(n)) problem(n, 'Unsupported import assignment')
      if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
        const to = dynamic.callable(n,n.tagName,checker.getResolvedSignature(n)?.declaration)
        if (to) calls.push({ ...at(n), from, to })
      }
      if (ts.isCallExpression(n)) {
        if (n.expression.kind === ts.SyntaxKind.ImportKeyword || n.expression.getText()==='require')
          problem(n, 'Dynamic code or module loading')
        const reflected=dynamic.reflectCall(n)
        if(reflected) {
          const {binding,method,args,proof}=reflected
          operation(n,binding,from,method,['get','has'].includes(method)?'read':'write',args,proof)
        } else {
          const resolved=dynamic.dispatch(n)
          if(resolved?.to) invocation(n,from,resolved)
          else if(!resolved) {
            const decl = checker.getResolvedSignature(n)?.declaration
            const to = dynamic.callable(n,n.expression,decl)
            if (to) invocation(n,from,{to})
            if(!knex.claimed(n,from,decl)&&!drizzle.claimed(n,decl))inspectClient(n,from,decl,to)
          }
        }
      }
      if (ts.isIdentifier(n) || member(n)) {
        const p = n.parent
        const nameOnly = (p.name === n && !ts.isShorthandPropertyAssignment(p)) ||
          ts.isExportSpecifier(p) || ts.isTypeQueryNode(p)
        if (!nameOnly && !dynamic.consumed.has(n)) {
          const key = target(n)
          const id = entities.get(key)
          if (id) recordAccess(n, id, from)
          const to=functions.get(key)
          if(to&&dynamic.parameters&&ts.isBindingElement(p)&&p.propertyName===n)bindingRefs.push([n,to,from])
          else if(to)indirect(n,to,from)
          if (namespaces.has(key) && !(member(p) && p.expression === n && methodName(p)))
            problem(n, 'Cannot resolve namespace access')
        }
      }
      ts.forEachChild(n, child => visit(child, from))
    }
    visit(file, file.fileName + '#<module>')
  }
  // Destructured parameters can be declared before or after their callers.
  dynamic.parameters?.finish(calls)
  for(const [n,to,from] of bindingRefs)if(!dynamic.consumed.has(n))indirect(n,to,from)
  for(const fact of loads) if(nonScalarMaps.has(fact.binding)) {
    fact.kind='unknown'
    fact.method='get mutable value'
  }
  symbols.sort((a, b) => compare(a.id, b.id))
  return { engine: 'typescript@' + ts.version, files: files.map(f => f.fileName), symbols, exports, imports, calls, accesses,
    references, queries:sqlite.queries, tables:[...kysely.tables,...knex.tables,...drizzle.tables], problems }
}
