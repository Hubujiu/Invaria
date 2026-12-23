import { hash } from '../../../../core/util.mjs'
import { composePath } from '../../../../core/path-origin.mjs'
import { localPaths } from './local-paths.mjs'
import { callbackReceiver, containerOperation, receiverMethod, resultUse } from './collections.mjs'
import { projectedArguments } from './projections.mjs'
import { returning } from './return-guards.mjs'
import { prototypeCalls } from './prototype-calls.mjs'

// Emit value origins using the same lexical bindings as calls. Looking up
// a member is distinct from invoking its receiver. Only the linker knows
// whether an imported name and its actual provider coincide.
export function transfers(ts,ast,{shape,declarations,location,resolve,staticOperation,fields,files,captures,branches,producer}) {
  const {unwrap,outer,member,symbol,constant,literal,fn,write,reassigned} = ast
  const rows = [], boundaries = new WeakSet(), explicitCalls = new WeakSet()
  const states = new Set([...declarations.values()].filter(d=>d.kind==='state').map(d=>d.id))
  const shared = new Map([...declarations.values()].filter(d=>d.kind==='state' &&
    ['Array','Object'].includes(d.protocol)).map(d=>[d.id,d]))
  function moduleContainer(node) {
    if (!shared.size) return
    const n=unwrap(node)
    if (!ts.isIdentifier(n)) return
    return shared.get(binding(n)?.symbol)
  }
  const collection = node=>fields?.collection(node) ?? captures?.collection(node) ?? moduleContainer(node)
  function operationAt(call) {
    return staticOperation(call) ?? containerOperation(ts,ast,call,collection)
  }
  // TypeScript's leading this parameter has no runtime argument slot.
  const parameters = owner=>ts.getThisParameter(owner) ? owner.parameters.slice(1) : owner.parameters
  const projections = projectedArguments(ts,ast,{declarations,fields,parameters,emit})
  const prototypeCall = prototypeCalls(ts,ast,{fields,declarations})
  function emit(node,from,kind,value,extra={}) {
    if (value) rows.push({...location(node),from,kind,value,...extra,...resultUse(ts,ast,node,extra.method),
      ...(!extra.operation && ['invoke','receiver'].includes(kind) && {expressionHash:hash(node.getText().slice(0,360))})})
  }
  function selector(n,entry=false) {
    const key = literal(n)
    // Property access applies ToPropertyKey, Map lookup preserves key types.
    return typeof key==='string' || Number.isSafeInteger(key) ? {key:entry ? key : String(key)} : {}
  }
  // Index each class once, including non-method declarations that make a
  // lookup ambiguous. A string property named "#f" cannot access private #f.
  const methods = new Map(), selfCalls = new WeakSet()
  const overrides = new Map()
  if (fields) ast.writes.each((receiver,key)=>{
    const ref = shape(receiver)
    if (!ref.targetFile || !ref.target || ref.dynamic ||
        ref.chain.length!==1 || ref.chain[0].name!=='prototype') return
    if (!overrides.has(ref.target)) overrides.set(ref.target,new Set())
    overrides.get(ref.target).add(key)
  })
  const stat = d=>!!d.modifiers?.some(m=>m.kind===ts.SyntaxKind.StaticKeyword)
  const decorated = d=>!!ts.getDecorators(d)?.length
  const keyOf = (owner,name,privateName)=>(stat(owner)?'static':'instance')+(privateName?'#':'.')+name
  function method(owner,node,name) {
    if (decorated(owner) || decorated(owner.parent)) return
    const branded = ts.isPropertyAccessExpression(node) && ts.isPrivateIdentifier(node.name)
    if (!stat(owner) && !branded) {
      // Use the same declaration, constructor and replacement checks for
      // this.m() as for a stored instance of the class.
      return declarations.get(fields.methods(owner.parent)?.get(name))?.id
    }
    let index = methods.get(owner.parent)
    if (!index) {
      index = new Map()
      for (const m of owner.parent.members) {
        if (typeof m.name?.text!=='string' || ast.overloads.erased.has(m) && !stat(m)) continue
        const key = keyOf(m,m.name.text,ts.isPrivateIdentifier(m.name))
        index.set(key,!index.has(key) && ts.isMethodDeclaration(m) && !decorated(m) &&
          !m.parameters.some(decorated) && !ast.overloads.invalid.has(m) ? declarations.get(m)?.id : undefined)
      }
      methods.set(owner.parent,index)
    }
    return index.get(keyOf(owner,name,branded))
  }
  function binding(node) {
    if (!ts.isIdentifier(node) && !member(node)) return
    const value = shape(node)
    if (value.target && !value.chain.length && !value.dynamic)
      return {symbol:value.target,...(value.targetFile && {imported:true})}
    // A mutable namespace can expose the initial provider as a candidate,
    // without giving it the immutable binding used for a static call.
    if (member(node) && ts.isIdentifier(node.expression)) {
      const ref = symbol(node.expression), d = ref?.valueDeclaration ?? ref?.declarations?.[0]
      const init = d && ts.isVariableDeclaration(d) && d.initializer
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : literal(node.argumentExpression)
      if (typeof key==='string' && init && init.end<=node.pos && !reassigned.has(ref) &&
          !value.dynamic && !ast.writes.replaced(ref,key) &&
          ref.declarations?.length===1 && ts.isCallExpression(init) && ts.isIdentifier(init.expression) &&
          init.expression.text==='require' && !symbol(init.expression)?.declarations?.length &&
          init.arguments.length===1 && ts.isStringLiteral(init.arguments[0])) {
        const file = resolve(init.arguments[0].text)
        if (file) return {symbol:file+'#'+key,imported:true,declared:true}
      }
    }
    if (member(node)) {
      const delegate = fields?.delegate(node)
      const id = declarations.get(delegate?.method)?.id
      if (id) return {symbol:id,declared:true}
      const derived = declarations.get(delegate?.derived)
      if (derived?.kind==='type') return {registry:derived.id,key:delegate.name}
      if (delegate?.ctor) {
        const provider = shape(delegate.ctor)
        const changes = overrides.get(provider.target)
        if (provider.target && provider.targetFile && !provider.dynamic && !provider.chain.length &&
            !changes?.has(undefined) && !changes?.has(delegate.name))
          return {registry:provider.target,imported:true,key:delegate.name}
      }
    }
    if (member(node) && unwrap(node.expression).kind===ts.SyntaxKind.ThisKeyword) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : literal(node.argumentExpression)
      const owner = fields?.receiver(node.expression)
      if (typeof key!=='string' || !owner || !fn(owner)) return
      const id = method(owner,node,key)
      if (id) {
        if (!stat(owner)) selfCalls.add(node)
        return {symbol:id,declared:true}
      }
    }
  }
  function entries(node) {
    const slot = collection(node)
    return slot ? {registry:slot.id} : table(node)
  }
  function table(node,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node), value = binding(n)
    if (value?.symbol) return {registry:value.symbol,...(value.imported && {imported:true})}
    if (!ts.isIdentifier(n)) return
    const ref = symbol(n), d = ref?.valueDeclaration
    if (!d || !constant(d) || !d.initializer || reassigned.has(ref)) return
    const init = unwrap(d.initializer)
    if (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init)) {
      const id = declarations.get(d)?.id
      if (id) return {registry:id}
    } else if (ts.isIdentifier(init) || member(init)) return table(init,depth+1)
  }
  function value(node,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node)
    const direct = binding(n)
    if (direct) return direct
    if (fn(n)) {
      const id = declarations.get(n)?.id
      if (id) return {symbol:id}
    }
    if (ts.isIdentifier(n)) {
      const captured = captures?.collection(n)
      if (captured) return {symbol:captured.id,declared:true}
      const ref = symbol(n), decl = ref?.valueDeclaration
      if (!decl || reassigned.has(ref) && !captures?.fallback(n)) return
      if (ts.isParameter(decl) && !decl.dotDotDotToken && ts.isIdentifier(decl.name)) {
        const owner = declarations.get(decl.parent)?.id
        const index = parameters(decl.parent).indexOf(decl)
        // The host matches ordinary initializers to the original argument
        // slot. A guarded fallback or a later assignment can replace it.
        const stable = ref.declarations?.length===1 && !reassigned.has(ref) && !captures?.fallback(n)
        if (owner && index>=0) return {owner,index,...(stable && {stable:true})}
      }
      if (constant(decl) && ts.isIdentifier(decl.name)) return value(decl.initializer,depth+1)
    }
    if (member(n)) {
      const slot = collection(n.expression)
      // A Map's named properties are not Map entries. Array indices and
      // dictionary keys are ordinary JS properties, including numeric keys.
      let source
      if (!slot) source = table(n.expression)
      else if (slot.protocol==='Object') source = {registry:slot.id}
      else if (slot.protocol==='Array' && ts.isElementAccessExpression(n)) {
        const index = literal(n.argumentExpression)
        if (index===undefined || /^(0|[1-9][0-9]*)$/.test(String(index))) source = {registry:slot.id}
      }
      if (source) return {...source,channel:'property',...(ts.isElementAccessExpression(n) ?
        selector(n.argumentExpression) : {key:n.name.text})}
    }
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression)
      const called = binding(callee) ?? (fn(callee) && value(callee,depth+1))
      if (called?.symbol) return {result:called.symbol,...(called.imported && {imported:true})}
      const method = operationAt(n)?.method
      if (method==='get' || method==='at') {
        const source = entries(callee.expression)
        if (source) return {...source,channel:method==='get' ? 'entry':'property',
          requiresMethod:method,...selector(n.arguments[0],method==='get')}
      }
    }
  }
  // Preserve a directory root across a join and any subsequent helper calls.
  // A stable module constant also has an identity, even when its literal
  // initializer does not denote a function, registry or state binding.
  function projectPath(path,base) {
    if (!base || !path?.directory) return base
    return {...base,resourceKind:'directory',pathRelation:composePath(path.relation,base.pathRelation)}
  }
  function payload(node,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node)
    const path = ts.isCallExpression(n) && files.derived(n)
    if (path) return projectPath(path,payload(path.base,depth+1))
    const slot = fields?.lookup(n)
    if (files.descriptor(n) || slot && (slot.decl.type?.kind===ts.SyntaxKind.NumberKeyword ||
        files.descriptor(slot.initial))) return
    const direct = fields?.reference(n) ?? value(n) ?? projections.selected(n)
    if (direct) return direct
    if (!ts.isIdentifier(n)) return
    const ref = symbol(n), d = ref?.valueDeclaration
    if (!d || !constant(d) || !ts.isIdentifier(d.name) || reassigned.has(ref)) return
    const alias = payload(d.initializer,depth+1)
    if (alias) return alias
    const decl = declarations.get(d)
    if (decl?.kind==='value') return {symbol:decl.id}
  }
  function store(n,from,ref,key,input,channel='property',requiresMethod) {
    if (ref) emit(n,from,'store',payload(input),{to:ref.registry,channel,
      ...(requiresMethod && {requiresMethod}),...(ref.imported && {imported:true}),...key})
  }
  // Follow the object being accessed, not the member value. A parameter
  // can be forwarded through a const alias before the first property use.
  const K = ts.SyntaxKind
  const primitiveKinds = new Set([K.StringKeyword,K.NumberKeyword,K.BooleanKeyword,K.BigIntKeyword,
    K.SymbolKeyword,K.UndefinedKeyword,K.NeverKeyword,K.VoidKeyword])
  function primitive(type) {
    return type && (primitiveKinds.has(type.kind) || ts.isLiteralTypeNode(type) ||
      ts.isParenthesizedTypeNode(type) && primitive(type.type) ||
      ts.isUnionTypeNode(type) && type.types.every(primitive))
  }
  function receiver(node,reading,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node), direct = binding(n)
    if (direct) return direct.imported || states.has(direct.symbol) ? direct : undefined
    // The field visitor already owns accesses through an immutable alias
    // to a nested collection. Recovering its parent registry here would
    // report the same operation twice, with two different identities.
    const slot = fields?.lookup(n)
    if (slot?.parent || slot?.children) return
    if (ts.isIdentifier(n)) {
      const ref = symbol(n), d = ref?.valueDeclaration
      if (!d || reassigned.has(ref) && !captures?.fallback(n)) return
      if (captures?.collection(n)) return value(n)
      // Primitive metadata such as string length is not a resource lookup.
      if (ts.isParameter(d)) return reading && primitive(d.type) ? undefined : value(n)
      if (constant(d) && ts.isIdentifier(d.name)) {
        const initial = d.initializer && unwrap(d.initializer)
        if (initial && member(initial) && collection(initial.expression)) return value(initial)
        return receiver(d.initializer,reading,depth+1)
      }
    }
    if (member(n)) return receiver(n.expression,reading,depth+1)
    if (ts.isCallExpression(n)) return value(n)
  }
  function property(n,from) {
    const node = outer(n), p = node.parent
    // A property used as the callee belongs to the invocation. In a
    // longer property chain only the final operation gets an observation.
    if ((member(p) || ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression===node ||
        ts.isTaggedTemplateExpression(p) && p.tag===node || ts.isPartOfTypeNode(n)) return
    const action = write(node), site = action?.site ?? node
    const base = receiver(n.expression,!action) ?? projections.selected(n.expression)
    if (!base) return
    emit(site,from,'receiver',base,{...(base.result && producer(n.expression,from,files.derived)),operation:{
      kind:action ? 'write':'read',method:action?.method ?? (ts.isElementAccessExpression(n) ? '[]':'.'),
      ...(action?.previous && {previous:{...location(node),expression:node.getText().slice(0,360)}}),
      certainty:'open',expression:site.getText().slice(0,360)
    }})
  }
  function populate(source,init,protocol,from) {
    if (!source) return
    if (ts.isObjectLiteralExpression(init)) {
      for (const p of init.properties) {
        if (!p.name) continue
        const key = ts.isComputedPropertyName(p.name) ? selector(p.name.expression) :
          ts.isIdentifier(p.name) ? {key:p.name.text} : selector(p.name)
        if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p))
          store(p,from,source,key,ts.isMethodDeclaration(p) ? p : p.initializer ?? p.name)
      }
    } else if (ts.isArrayLiteralExpression(init)) {
      for (const [i,element] of init.elements.entries()) {
        if (ts.isSpreadElement(element)) break
        store(element,from,source,{key:String(i)},element)
      }
    } else if (['Map','WeakMap'].includes(protocol) && init.arguments?.length) {
      const entries = unwrap(init.arguments[0])
      if (ts.isArrayLiteralExpression(entries)) for (const element of entries.elements) {
        const pair = unwrap(element)
        if (ts.isArrayLiteralExpression(pair) && pair.elements.length>=2 && !ts.isSpreadElement(pair.elements[0]))
          store(pair,from,source,selector(pair.elements[0],true),pair.elements[1],'entry')
      }
    }
  }
  const untrackedReturns = []
  const local=localPaths(ts,ast,{files,declarations,parameters,payload,projectPath})
  function returned(n,from,expression) {
    let owner = n.parent
    while (owner && !fn(owner)) owner = owner.parent
    // A duplicate declaration may leave the ordinary visitor in its
    // enclosing scope. Its result cannot belong to that scope.
    if (declarations.get(owner)?.id!==from) return
    const single = n===expression || ts.isBlock(n.parent) && n.parent.statements.length===1 &&
      fn(n.parent.parent) && n.parent.parent.body===n.parent
    const pending = [expression]
    while (pending.length) {
      const expr = unwrap(pending.pop())
      if (ts.isConditionalExpression(expr)) {
        const kind = unwrap(expr.condition).kind
        if (kind!==ts.SyntaxKind.TrueKeyword) pending.push(expr.whenFalse)
        if (kind!==ts.SyntaxKind.FalseKeyword) pending.push(expr.whenTrue)
      } else {
        // A returned alias cannot borrow an invocation at another site.
        const origin=payload(expr)
        const paths=origin ? undefined : local.results(expr,n,from)
        if (paths) for (const value of paths) emit(expr,from,'result',value)
        if (!origin && !paths?.every(Boolean) && expr.kind!==ts.SyntaxKind.NullKeyword && !ts.isVoidExpression(expr) &&
            !(ts.isIdentifier(expr) && expr.text==='undefined' && !symbol(expr)?.declarations?.length))
          untrackedReturns.push({...location(expr),from})
        const projected=single && expr===unwrap(expression) && !origin?.awaited &&
          (origin?.owner===from && origin.stable || origin?.result && ts.isCallExpression(expr))
        emit(ts.isCallExpression(expr) ? expr : n,from,'result',origin,projected ? {singleReturn:true} : {})
        if (ts.isCallExpression(expr)) emit(expr,from,'result',{invocation:hash(expr.getText().slice(0,360))})
      }
    }
  }
  function visit(n,from,candidate) {
    if (candidate) {
      const {value:origin,...extra} = candidate
      emit(n,from,'invoke',origin,extra)
      fields?.invoked.add(n)
    }
    const field = fields?.initializers.get(n)
    if (field?.slot.data.protocol)
      populate({registry:field.slot.id},field.initial,field.slot.data.protocol,from)
    if (member(n)) property(n,from)
    else if (ts.isVariableDeclaration(n) && n.initializer && constant(n) && ts.isIdentifier(n.name)) {
      populate(entries(n.name),unwrap(n.initializer),declarations.get(n)?.protocol,from)
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind===ts.SyntaxKind.EqualsToken && member(unwrap(n.left))) {
      const target = value(unwrap(n.left))
      if (target?.registry) store(n,from,target,target.key===undefined ? {} : {key:target.key},n.right)
    } else if (fn(n)) {
      for (const [index,p] of parameters(n).entries()) {
        if (!ts.isIdentifier(p.name)) continue
        const fallback = captures?.fallback(p.name)
        // Keep real arguments in the parameter's input set. The container
        // created on the fallback path is one more possible receiver.
        if (fallback) emit(fallback.guard ?? p,from,'default',{symbol:fallback.id,declared:true},{to:from,index})
        else if (p.initializer) emit(p,from,'default',payload(p.initializer),{to:from,index})
      }
      if (ts.isArrowFunction(n) && !ts.isBlock(n.body) && !n.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword))
        returned(n.body,from,n.body)
    } else if (ts.isReturnStatement(n) && n.expression) {
      if (returning(ts,ast,n)) returned(n,from,n.expression)
    } else if (ts.isNewExpression(n)) {
      // A constructor receives these values. No implementation or callback
      // invocation follows from the presence of an argument.
      for (const [index,arg] of (n.arguments ?? []).entries()) {
        if (ts.isSpreadElement(arg)) break
        emit(n,from,'argument',value(arg),{index})
      }
    } else if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression), explicit = !candidate && prototypeCall(n)
      const target = explicit ? {symbol:explicit.to,declared:true} : value(callee)
      const operation = operationAt(n)
      const invocation = !candidate && target && (!target.symbol || target.declared) && (!operation || target.imported)
      if (invocation) {
        const method=target.registry && (target.imported || states.has(target.registry)) &&
          target.channel==='property' && member(callee) &&
          receiverMethod(ts,ast,n)
        emit(n,from,'invoke',target,explicit?.guards ? {guards:explicit.guards} :
          method && method===target.key ? {method} : {})
        fields?.invoked.add(n)
        if (target.declared) {
          boundaries.add(n)
          if (explicit) {
            explicitCalls.add(n)
            branches.call(n,from,target.symbol,false,explicit.args)
          }
          else branches.invocation(n,from,target.symbol)
        }
      }
      // A chained lookup and the operation on its result have separate
      // receivers. Neither site can borrow the other's method contract.
      if (operation && member(callee) && collection(callee.expression)) boundaries.add(n)
      if (member(callee)) {
        const base = value(callee.expression) ?? projections.selected(callee.expression)
        if (!candidate && !invocation && (captures?.collection(callee.expression) || moduleContainer(callee.expression))) {
          emit(n,from,'receiver',base,operation ? {method:operation.method} : {})
        } else if (!candidate && !invocation && (base?.owner || base?.result ||
            base?.registry && base.requiresMethod)) {
          const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : literal(callee.argumentExpression)
          const method = receiverMethod(ts,ast,n)
          if (base.owner || method) emit(n,from,['call','apply'].includes(name) ? 'invoke':'receiver',base,{
            ...(base.result && producer(callee.expression,from,files.derived)),
            ...(method && !projections.replaced(base,method) &&
              !ast.writes.replaced(ast.writes.lexical(callee.expression),method) && {method})})
        }
        if (operation?.method==='set' && n.arguments.length>=2 &&
            !ts.isSpreadElement(n.arguments[0]))
          store(n,from,entries(callee.expression),selector(n.arguments[0],true),n.arguments[1],'entry','set')
        // Appending does not prove an exact index or invoke a supplied function.
        if (['push','unshift'].includes(operation?.method)) {
          const destination = entries(callee.expression)
          for (const arg of n.arguments) store(n,from,destination,{},arg,'property',operation.method)
        }
      }
      // An instance delegation can bind inputs only on this particular
      // invocation. Imported providers are resolved by the host, after
      // linking their class declarations and checking replacements.
      const instance = invocation && (target.registry && !target.channel && target.key!==undefined ||
        target.declared && member(callee) && (selfCalls.has(callee) || fields?.delegate(callee)?.method))
      const proof = explicit || instance ? {expressionHash:hash(n.getText().slice(0,360))} : {}
      for (const [index,arg] of (explicit?.args ?? n.arguments).entries()) {
        if (ts.isSpreadElement(arg)) break
        const destination = target?.symbol ? {to:target.symbol,...(target.imported && {imported:true}),
          ...(target.declared && {declared:true}),...(explicit?.guards && {guards:explicit.guards}),
          ...proof} : proof
        if (!projections.argument(n,arg,from,index,destination)) {
          const source=payload(arg)
          const callback = !index && source && !source.resourceKind && !destination.to && !instance && !candidate &&
            callbackReceiver(ts,ast,n,collection,binding,states)
          const at=source?.result && (destination.to || callback) && !destination.declared &&
            producer(arg,from,files.derived)
          emit(n,from,'argument',source,{index,...destination,...at,...(callback &&
            {callback:{...callback,argumentSite:location(arg)},expression:arg.getText().slice(0,360)})})
        }
      }
      return files.observe(n,arg=>local.operand(arg,n,from),(base,operation,address)=>{
        // A named path designates the file at this operation. Loading the
        // path reference must not create a second access to its carrier.
        if (fields?.lookup(address)?.id===base.symbol && base.symbol) fields.addresses.add(address)
        emit(n,from,'receiver',base,{operation,...(base.result && producer(local.source(address),from,files.derived))})
      })
    }
  }
  return {visit,rows,value,boundaries,explicitCalls,untrackedReturns,finish:projections.finish}
}
