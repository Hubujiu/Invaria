import {object,list,string} from '../../../../core/schema.mjs'
import { issue } from '../../../../core/facts.mjs'
import { locations, methodOverloads, program, importResolver, syntax } from './ast.mjs'
import { shapes } from './anchors.mjs'
import { fingerprint } from './fingerprint.mjs'
import { commonExports } from './commonjs.mjs'
import { transfers } from './flow.mjs'
import { propertyDispatch } from './accessors.mjs'
import { instanceFields, privateName } from './fields.mjs'
import { containerType, collectionMethods, replacements } from './collections.mjs'
import { propertyWrites } from './writes.mjs'
import { filesystem } from './filesystem.mjs'
import { capturedContainers } from './captures.mjs'
import { deferredScopes } from './deferred.mjs'
import { classifyValues } from './value-kinds.mjs'
import { branchArguments } from './branch-arguments.mjs'

export const manifest = {
  id:'lang-ecmascript', kind:'language', version:'3.0.0', optionsKey:'ecmascript',
  languages:['TypeScript','JavaScript'], extensions:['.ts','.tsx','.mts','.js','.jsx','.mjs','.cjs','.cts'],
  sample:{'src/probe.ts':'export function probe():void {}'},
  configSchema:object({paths:{type:'object',additionalProperties:{...list(string),minItems:1}}}),
  description:'TypeScript AST, lexical symbols, static imports and immutable aliases', batch:true
}

export function parse({ files, options, paths, virtualStubs }) {
  const index = new Set(paths)
  const byFile = {}
  // The cache unit is a file. The TS checker merges global JS assignments
  // across its program, even with forced modules. A different cache batch
  // must not change lexical bindings, documentation or inferred signatures.
  for (const [file,body] of Object.entries(files)) {
    const compiler = program({[file]:body},virtualStubs)
    byFile[file] = analyze(file,compiler,index,options)
  }
  return { byFile }
}

function analyze(file,{ts,program,checker},paths,options) {
  const sf = program.getSourceFile(file)
  const {location,position} = locations(ts,sf)
  const ir = { engine:'typescript@' + ts.version, symbols:[],imports:[],exports:{},reexports:[],calls:[],accesses:[],
    references:[],anchors:[],providers:[],consumers:[],parseErrors:[],uncertainties:[] }
  for (const d of program.getSyntacticDiagnostics(sf)) {
    const {line,character} = position(d.start ?? 0)
    ir.parseErrors.push({ site:{file,line:line+1,column:character+1},code:'SYNTAX',
      message:'TS' + d.code + ' ' + ts.flattenDiagnosticMessageText(d.messageText,'\n') })
  }
  if (ir.parseErrors.length) return ir
  const ast = syntax(ts,checker,sf)
  ast.writes = propertyWrites(ts,ast,sf)
  const { symbol,member,fn,walk,constant,unwrap,reassigned } = ast
  const bindings = new Map(), declarations = new Map(), dependencies = new Set()
  const resolve = importResolver(file,paths,options,manifest.extensions,dependencies)
  const module = file + '#<module>'
  const shape = shapes(ts,ast,bindings)
  const anchor = (n,kind,from,data) => {
    const id = file + ':' + n.getStart(sf) + '-' + n.end + ':' + kind
    ir.anchors.push({ ...location(n),...data,id,kind,from })
  }
  const flag = (n,kind,from,message,extra = {}) =>
    ir.uncertainties.push(issue(kind,location(n),message,{ enclosing:from, expression:n.getText().slice(0,360), ...extra }))

  function forward(n,target,imported,name) {
    ir.reexports.push({...location(n),target,imported,name,...(imported==='*' && {exclude:['default']})})
  }
  function importAt(n,spec,names,typeOnly = false) {
    const target = resolve(spec)
    const ids = []
    const exporting = ts.isExportDeclaration(n)
    if (exporting && !n.exportClause && !typeOnly && target) forward(n,target,'*','*')
    for (const [name,local,erased] of names) {
      ids.push(name)
      if (typeOnly || erased) continue
      if (exporting) {
        if (target) forward(n,target,name,local.text)
        continue
      }
      const ref = local && symbol(local)
      if (ref && !reassigned.has(ref)) bindings.set(ref,{ module:spec, imported:name, ...(target && {targetFile:target}),
        ...(name === '*' ? {namespace:true,...(ts.isVariableDeclaration(n) && {commonDefault:true})} : target ? {target:target + '#' + name} : {}) })
    }
    anchor(n,'import-anchor',module,{ module:spec, names:ids, ...(target && {target}) })
    if (target) ir.imports.push({ ...location(n),target,names:ids.length ? ids : ['*'],...(typeOnly && {typeOnly}) })
    else if (spec.startsWith('.')) flag(n,'ambiguous-link',module,'Missing local import ' + spec,
      {subject:{kind:'import',effectBound:'unknown-effect'}})
  }
  for (const n of sf.statements) {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      const clause = n.importClause ?? n.exportClause
      const args = clause?.namedBindings ?? clause
      const names = []
      if (clause?.name && ts.isImportDeclaration(n)) names.push(['default',clause.name])
      if (args && ts.isNamespaceImport(args)) names.push(['*',args.name])
      for (const spec of args?.elements ?? []) names.push([(spec.propertyName ?? spec.name).text,spec.name,spec.isTypeOnly])
      importAt(n,n.moduleSpecifier.text,names,!!(clause?.isTypeOnly || n.isTypeOnly))
    }
    if (ts.isVariableStatement(n)) for (const d of n.declarationList.declarations) {
      const init = d.initializer
      if (!init || !constant(d) || !ts.isCallExpression(init) || init.expression.getText() !== 'require' ||
          symbol(init.expression)?.declarations?.length || !ts.isStringLiteral(init.arguments[0] ?? {})) continue
      const names = ts.isObjectBindingPattern(d.name) ? d.name.elements.map(e => [(e.propertyName ?? e.name).text,e.name]) : [['*',d.name]]
      importAt(d,init.arguments[0].text,names)
    }
  }

  const ids = new Set(), nested = new Map(), classes = [], locals = []
  walk(sf,n => {
    if (ts.isClassLike(n)) classes.push(n)
    const variable = ts.isVariableDeclaration(n)
    const top = variable && ts.isSourceFile(n.parent.parent.parent)
    if (variable && !top && n.initializer && constant(n) && ts.isIdentifier(n.name)) locals.push(n)
    if (!fn(n) && !(top && n.initializer && !fn(n.initializer) && ts.isIdentifier(n.name))) return
    const assigned = ts.isBinaryExpression(n.parent) && ts.isPropertyAccessExpression(n.parent.left) &&
      ['exports','module.exports'].includes(n.parent.left.expression.getText()) ? n.parent.left.name : undefined
    const nameNode = n.name ?? (ts.isVariableDeclaration(n.parent) ? n.parent.name : assigned)
    const name = nameNode && ts.isPrivateIdentifier(nameNode) ? privateName(nameNode) :
      nameNode?.getText() ?? (n.modifiers?.some(t => t.kind === ts.SyntaxKind.DefaultKeyword) ? 'default' : '<callback>')
    const ref = nameNode && symbol(nameNode)
    const site = location(n)
    const outer = top || ts.isSourceFile(n.parent) ||
      (ts.isVariableDeclaration(n.parent) && ts.isSourceFile(n.parent.parent.parent.parent))
    if (!outer) nested.set(name,(nested.get(name) ?? 0)+1)
    const id = file + '#' + name + (outer ? '' : '@' + nested.get(name))
    if (ids.has(id)) {
      flag(n,'ambiguous-link',module,'Multiple declarations for ' + name)
      bindings.delete(ref)
      return
    }
    ids.add(id)
    const init = variable && unwrap(n.initializer)
    const protocol = variable && constant(n) && containerType(ts,ast,init)
    const kind = variable ? protocol ? 'state' : 'value' : 'function'
    const doc = ref ? ts.displayPartsToString(ref.getDocumentationComment(checker)) : ''
    const item = { ...site,id,name,kind,doc,...(protocol && {protocol}) }
    if (fn(n)) {
      const signature = checker.getSignatureFromDeclaration(n)
      if (signature) item.signature = checker.signatureToString(signature,n,ts.TypeFormatFlags.NoTruncation)
    }
    ir.symbols.push(item)
    declarations.set(n,item)
    if (ref && kind !== 'value' && !reassigned.has(ref) && !(ts.isVariableDeclaration(n.parent) && !constant(n.parent)))
      bindings.set(ref,{ target:id,kind })
    if (fn(n) && ts.isVariableDeclaration(n.parent) && constant(n.parent)) {
      const alias = symbol(n.parent.name)
      if (alias && !reassigned.has(alias)) bindings.set(alias,{target:id,kind})
    }
  })

  function expose(name,target) {
    const key = file + '#' + name
    if (ir.exports[key]===target) return
    ir.exports[key] = target
    const decl = declarationsById.get(target)
    if (decl) ir.providers.push({ ...decl,key:'source:' + key })
  }
  const declarationsById = new Map(ir.symbols.map(s => [s.id,s]))
  ast.overloads = methodOverloads(ts,program,checker,sf,classes)
  ast.writes.bind(shape)
  const fields = classes.length ? instanceFields(ts,sf,ast,classes,location,reassigned,ids,shape) : undefined
  const dispatch = [], bases = []
  // Keep instance methods in a separate namespace from static properties,
  // entries and exports. A local base can supply a derived implementation
  // without becoming accessible from another module by its own name.
  function registerType(d) {
    if (!ts.isClassDeclaration(d) || d.parent!==sf || !d.name || declarations.has(d) ||
        ast.singleClass(symbol(d.name))!==d) return
    const name = d.name.text, id = file+'#'+name
    const methods = fields?.methods(d)
    // A class without methods can still provide a base constructor.
    if (!ids.has(id) && methods) {
      const item = {...location(d),id,name,kind:'type'}
      ids.add(id)
      declarations.set(d,item)
      declarationsById.set(id,item)
      ir.symbols.push(item)
      const shadows = fields.shadows.get(d), bound = fields.bindings.get(d)
      for (const shadow of shadows ?? []) {
        const key = shadow==null ? undefined : String(shadow)
        if (key?.startsWith('private:')) continue
        dispatch.push({...location(d),from:module,kind:'replace',value:{symbol:id},shadow:true,
          ...(key?.trim() && {key})})
      }
      // The constructor may bind a method declared by a different class.
      // Such an implementation has no evidence for this particular bind.
      if (bound && !shadows?.has(undefined)) for (const key of bound) if (!shadows?.has(key)) {
        const witnessed = key===undefined ? [...methods.values()].some(m=>declarations.has(m)) :
          declarations.has(methods.get(key))
        dispatch.push({...location(d),from:module,kind:'replace',value:{symbol:id},shadow:true,
          ...(witnessed && {preservedBy:'bind'}),...(key?.trim() && {key})})
      }
      for (const [key,m] of methods) {
        const target = declarations.get(m)?.id
        if (!target) continue
        const guards = [{owner:id,members:[key]}]
        if (bound?.has(key) || bound?.has(undefined))
          guards.push({owner:id,members:[key],operator:'bind'},
            {owner:target,protocol:'Function',members:['bind']},
            {owner:target,protocol:'builtin:Object',members:['defineProperty']})
        for (const base of fields.constructors.get(m) ?? []) if (typeof base==='string')
          guards.push({owner:base,imported:true,members:[key]})
        dispatch.push({...location(m),from:module,kind:'store',to:id,key,
          value:{symbol:target,declared:true},guards})
      }
    }
  }
  for (const d of classes) if (fields.shadows.has(d) || fields.bindings.has(d) ||
      d.heritageClauses?.some(c=>c.token===ts.SyntaxKind.ExtendsKeyword)) {
    registerType(d)
    const parent = fields.bases.get(d)?.base
    if (parent && typeof parent!=='string') registerType(parent)
  }
  for (const [cls,{site,base,except,slots}] of fields?.bases ?? []) {
    const owner = declarations.get(cls), imported = typeof base==='string'
    const target = imported ? base : declarations.get(base)?.id
    if (owner?.kind!=='type' || !target || owner.id===target) continue
    bases.push({...location(site),owner:owner.id,base:target,...(imported && {imported:true}),except,
      ...(slots && {slots,protocol:'builtin:Object.prototype'})})
  }
  const operationAt = collectionMethods(ts,ast,shape,declarationsById)
  const fileSymbol = checker.getSymbolAtLocation(sf)
  if (fileSymbol) for (const exp of checker.getExportsOfModule(fileSymbol)) {
    if (sf.commonJsModuleIndicator && exp.declarations?.some(d=>ts.isPropertyAccessExpression(d) ||
        ts.isPropertyAssignment(d) || ts.isShorthandPropertyAssignment(d))) continue
    const s = exp.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exp) : exp
    const d = s?.valueDeclaration
    if (d && ts.isClassDeclaration(d) && ast.singleClass(s)===d) registerType(d)
    const decl = declarations.get(d) ?? declarations.get(d?.initializer)
    if (d && ts.isVariableDeclaration(d) && constant(d) && !reassigned.has(s) && d.initializer && !fn(d.initializer)) {
      const ref = shape(d.initializer)
      if (ref.target && !ref.dynamic && !ref.chain.length) {
        if (ref.targetFile) forward(d,ref.targetFile,ref.imported,exp.name)
        else expose(exp.name,ref.target)
        continue
      }
    }
    if (decl && !reassigned.has(s) && !(ts.isVariableDeclaration(d) && !constant(d) && decl.kind==='function'))
      expose(exp.name,decl.id)
  }
  for (const n of sf.statements) {
    if (ts.isExportDeclaration(n) && !n.moduleSpecifier && !n.isTypeOnly) {
      for (const spec of n.exportClause?.elements ?? []) {
        const ref = bindings.get(checker.getExportSpecifierLocalTargetSymbol(spec))
        if (!spec.isTypeOnly && ref?.targetFile && ref.imported!=='*')
          forward(n,ref.targetFile,ref.imported,spec.name.text)
      }
    }
  }
  if (sf.commonJsModuleIndicator) {
    const named = commonExports(ts,sf,ast,(n,message)=>flag(n,'mutable-alias',module,message))
    for (const [name,value] of named) {
      if (!value) continue
      const decl = declarations.get(value)
      if (decl) { expose(name,decl.id); continue }
      const ref = shape(value)
      if (ref.target && !ref.dynamic && !ref.chain.length) {
        if (ref.targetFile) forward(value,ref.targetFile,ref.imported,name)
        else expose(name,ref.target)
      }
    }
  }

  function edge(n,from,ref,kind,method) {
    const site = { ...location(n),from }
    if (kind==='call') branches.call(n,from,ref.target,!!ref.targetFile)
    if (ref.targetFile) {
      ir.consumers.push({ ...site,key:'source:' + ref.target,targetFile:ref.targetFile,kind,
        ...(method && {method,requiresOperation:true,expression:n.getText().slice(0,360)}) })
    } else if (kind === 'call') ir.calls.push({ ...site,to:ref.target })
    else if (kind === 'reference') ir.references.push({ ...site,to:ref.target,context:'callback' })
    else ir.accesses.push({ ...site,kind,binding:ref.target,method })
  }
  function candidates(ref) {
    const s = declarationsById.get(ref.target)
    return s ? [{ file:s.file,line:s.line,column:s.column,end:s.end,name:s.name,symbolId:s.id }] : []
  }
  function inline(node) {
    const expr = unwrap(node)
    if (ts.isFunctionExpression(expr) || ts.isArrowFunction(expr)) {
      const item = declarations.get(expr)
      if (item) return {target:item.id,kind:'function',chain:[]}
    }
  }
  function inspect(n,from,observed) {
    const data = shape(n), chain = data.chain, last = chain.at(-1)
    const method = last?.name, direct = data.direct
    const parent = n.parent
    const nested = member(parent) && parent.expression === n && ts.isCallExpression(parent.parent) &&
      !flow.boundaries.has(n)
    const expression = n.getText().slice(0,360)
    const subject = { kind:'call',effectBound:'may-call',...(data.target && {targetSymbol:data.target}),
      ...(data.parameter && {parameter:true}),
      ...(data.dispatchFiles && {dispatchFiles:data.dispatchFiles}),
      ...(data.targetFile && {targetFile:data.targetFile}),...(data.possibleTargets && { possibleTargets:data.possibleTargets }) }
    const state = data.kind === 'state'
    const indirect = {kind:'call',effectBound:'may-call',...(data.targetFile && {targetFile:data.targetFile})}
    const reflection = ['eval','Function'].includes(data.root) && !data.target ||
      ['Reflect','Proxy'].includes(data.root) && !data.local && !data.target ||
      ['call','apply','bind'].includes(method) && data.target && !direct && chain.length===1
    const staticCall = !data.dynamic && direct && data.target && !state && !ts.isNewExpression(n)
    const immediate = ts.isCallExpression(n) && inline(n.expression)
    const operation = !direct && (state || data.targetFile) && operationAt(n)
    let boundary
    // A path operation or deferred execution already owns this boundary.
    // Keep its anchor and callback arguments without another unknown call.
    if (observed) boundary = undefined
    else if (flow.explicitCalls.has(n))
      flag(n,'dynamic-dispatch',from,'Explicit receiver may invoke a declared method',{subject:indirect})
    else if (immediate) edge(n,from,immediate,'call')
    else if (reflection) flag(n,'reflection',from,'Reflective target requires review',{subject})
    else if (data.dynamic && !nested) {
      const choices = data.closed && direct ? data.possibleTargets.flatMap(target=>candidates({target})) : []
      const closed = choices.length>0 && choices.length===data.possibleTargets?.length
      flag(n,chain.some(k => k.name === null) ? 'dynamic-key':'dynamic-dispatch',
        from,'Target is selected at runtime',{subject:state ? indirect:subject,candidates:choices,candidateSetClosed:closed})
    }
    else if (staticCall) edge(n,from,data,'call')
    else if (operation) edge(n,from,data,operation.kind,operation.method)
    else if (!nested && (state || data.kind==='function' && data.target || method==='()'))
      flag(n,'dynamic-dispatch',from,'Unconfirmed method or returned callable',{subject:indirect})
    else if (!nested && (data.parameter || data.mutable || (!data.module && data.local))) {
      boundary = { kind:data.mutable ? 'mutable-alias':'dynamic-dispatch',subject,
        summary:'Open receiver or function parameter' }
    } else if (!nested && data.module && (!data.targetFile || !staticCall)) boundary = { subject }
    else if (!nested && (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
      data.root === 'require' && !ts.isStringLiteral(n.arguments?.[0] ?? {})))
      flag(n,'dynamic-dispatch',from,'Dynamic module loading')
    else if (!nested && data.root === 'require' && !constant(parent)) boundary = {subject}
    else if (!nested && !data.target && !data.module && !data.local && !ts.isNewExpression(n) &&
      !['Number','Math','Object','Array','String','Boolean','Error','JSON','console','Promise','Date','Symbol','require','Set','Map','BigInt','RegExp'].includes(data.root))
      boundary = {subject}
    anchor(n,'call-anchor',from,{ ...data,expression,nested,awaited:ts.isAwaitExpression(parent),
      ...(boundary && {boundary}) })
    for (const arg of n.arguments ?? []) {
      const node = unwrap(arg), callback = inline(node)
      if (!callback && !ts.isIdentifier(node) && !member(node)) continue
      const binding = callback ?? shape(node)
      if (ts.isNewExpression(n) && !binding.target) {
        const source = flow.value(node)
        if (source?.owner) {
          flag(arg,'callback-escape',from,'Constructor receives an unresolved argument',
            {subject:{kind:'symbol',effectBound:'may-escape',parameter:true}})
          continue
        }
        if (source?.declared && declarationsById.get(source.symbol)?.kind==='function') {
          flag(arg,'callback-escape',from,'Constructor receives a method value',
            {subject:{kind:'symbol',targetSymbol:source.symbol,effectBound:'may-escape'}})
          continue
        }
      }
      if (binding.dynamic || binding.chain.length || !binding.target) continue
      if (binding.targetFile) edge(arg,from,binding,'escape')
      else if (binding.kind === 'function') {
        edge(arg,from,binding,'reference')
        flag(arg,'callback-escape',from,callback ? 'Inline callback passed to another function' :
          'Callback is passed as a value',{ candidates:candidates(binding),
          subject:{ kind:'symbol',targetSymbol:binding.target,effectBound:'may-escape' } })
      }
      else if (binding.kind === 'state')
        flag(arg,'mutable-alias',from,'Mutable collection passed by reference',
          {subject:{kind:'access',targetSymbol:binding.target,effectBound:'may-escape'}})
    }
  }
  const captures = capturedContainers(ts,sf,ast,locals,declarations,bindings,location,ids)
  const files = filesystem(ts,ast,bindings,resolve,location)
  classifyValues(ts,ast,files,declarations,fields)
  const branches = branchArguments(ts,ast,{declarations,location,position,module})
  const deferred = deferredScopes(ts,ast,{classes,declarations,ids,ir,location,source:sf})
  const flow = transfers(ts,ast,{shape,declarations,location,resolve,staticOperation:operationAt,fields,files,
    captures,branches,producer:deferred.producer})
  const accessor = fields && propertyDispatch(ts,ast,{classes,fields,declarations,flag,flow,location})
  for (const row of dispatch) flow.rows.push(row)
  if (fields) for (const slot of fields.slots) ir.symbols.push(slot)
  if (captures) for (const slot of captures.slots) ir.symbols.push(slot)
  for (const row of deferred.registrations) flow.rows.push(row)
  function visit(n,from) {
    const enclosing = from
    from = deferred.scopes.get(n) ?? from
    const decl = declarations.get(n)
    if (decl) {
      const init = ts.isVariableDeclaration(n) && n.initializer
      const annotations = (ts.getDecorators(n) ?? []).map(d => d.expression.getText())
      anchor(n,'decl-anchor',from,{ name:decl.name,symbolId:decl.id,annotations,...(init && { value:shape(init) }) })
      if (fn(n)) from = decl.id
    }
    const candidate = deferred.candidate(n,flow.value,from)
    const construction = candidate && !candidate.channel && ts.isNewExpression(n)
    if (construction) flag(n,'dynamic-dispatch',from,'Construction may evaluate instance fields')
    const initializer = ts.isPropertyDeclaration(n) && deferred.scopes.get(n.initializer)
    branches.visit(n,from)
    const fileOperation = flow.visit(n,initializer || from,candidate)
    accessor?.(n,initializer || from)
    if (fields?.slots.length) fields.visit(n,from)
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) inspect(n,from,fileOperation || construction)
    ts.forEachChild(n,child => visit(child,fn(n) && ts.isComputedPropertyName(child) ? enclosing : from))
  }
  visit(sf,module)
  flow.finish()
  replacements(ts,ast,{declarations,location,shape,flow,fields,deferred,source:sf})
  ir.syntax = fingerprint(ts,sf,declarations,bindings,ast,fields,deferred.scopes)
  if (bases.length) ir.syntax.bases = bases
  if (fields) for (const row of fields.finish()) flow.rows.push(row)
  // A consumer in this very module can refer directly to the method.
  // Its constructor may still be patched by an importing module.
  if (dispatch.length) {
    const protectedMethods = new Map(dispatch.filter(r=>r.guards).map(r=>[r.value.symbol,r.guards]))
    for (const row of flow.rows) {
      // A consumer of this.make() depends on that producer, even when
      // the call was saved in a local or fed to a second guarded method.
      if (row.kind!=='replace' && row.value.result && !row.value.imported && protectedMethods.has(row.value.result))
        row.sourceGuards = protectedMethods.get(row.value.result)
      if (row.guards || row.channel || row.alternatives || !['invoke','store','argument'].includes(row.kind)) continue
      const method = row.declared ? row.to : row.value.declared && row.value.symbol
      if (protectedMethods.has(method)) row.guards = protectedMethods.get(method)
    }
  }
  if (flow.rows.length) ir.syntax.flow = flow.rows
  if (flow.untrackedReturns.length) ir.syntax.untrackedReturns = flow.untrackedReturns
  branches.finish(ir.syntax)
  ir.dependencies = [...dependencies]
  return ir
}
