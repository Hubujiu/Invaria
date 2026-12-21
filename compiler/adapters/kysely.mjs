// The compiler sees a closed, reviewed API surface. Never read a repository's
// node_modules or run a dialect, plugin, query builder or type generator.
export const kyselyModules=new Map([
  ['kysely','__invaria__/kysely.d.ts'],
  ['kysely-node-sqlite','__invaria__/kysely-node-sqlite.d.ts']
])
export const kyselyDeclarations=new Map([
  [kyselyModules.get('kysely-node-sqlite'),`
    export class SqliteDialect {constructor(options:{database:object})}
  `],
  [kyselyModules.get('kysely'),`
    type Cell=string|number|bigint|boolean|null
    type Row=Record<string,Cell>
    type Expr=(name:string,op:string,value:Cell)=>Cell
    interface CompiledQuery {readonly sql:string; readonly parameters:readonly unknown[]}
    interface Query {
      compile():CompiledQuery
      select(name:string|string[]):Query
      selectAll():Query
      values(values:Row|Row[]):Query
      set(values:Row|((expr:Expr)=>Row)):Query
      where(name:string,op:string,value:Cell):Query
      limit(count:number):Query
      offset(count:number):Query
      orderBy(name:string,direction?:string):Query
      returning(names:string|string[]):Query
      returningAll():Query
      execute():Promise<Row[]>
      executeTakeFirst():Promise<Row|undefined>
      executeTakeFirstOrThrow():Promise<Row>
    }
    export class Kysely<Database> {
      constructor(options:{dialect:object})
      selectFrom(name:string):Query
      updateTable(name:string):Query
      insertInto(name:string):Query
      replaceInto(name:string):Query
      deleteFrom(name:string):Query
      executeQuery(query:Query|CompiledQuery):Promise<{rows:Row[]}>
      destroy():Promise<void>
    }
  `]
])
const tableOps=new Map([['selectFrom','select'],['updateTable','update'],['deleteFrom','delete'],
  ['insertInto','insert'],['replaceInto','replace']])
const terminals=new Set(['execute','executeTakeFirst','executeTakeFirstOrThrow'])
const valid=name=>typeof name==='string' && /^[a-zA-Z_]\w*$/.test(name) && name!=='__proto__'

export function kyselyBindings(ts,files,{symbol,at,walk,problem,isConst,outer,unwrap,literal,scalar,sqlite,sdkReceiver,paths}) {
  const accepted=new Set(), constructors=new Map(), handles=new Map(), tables=[]
  for(const file of files) for(const stmt of file.statements) {
    if(!ts.isImportDeclaration(stmt))continue
    const mod=stmt.moduleSpecifier.text
    if(!kyselyModules.has(mod))continue
    const expected=mod==='kysely'?'Kysely':'SqliteDialect'
    const clause=stmt.importClause, names=clause?.namedBindings
    if(!names || !ts.isNamedImports(names) || !names.elements.length || clause.name ||
       !names.elements.every(e=>(e.propertyName??e.name).text===expected) ||
       Object.keys(paths??{}).some(p=>p===mod || p.includes('*') && mod.startsWith(p.split('*')[0]) && mod.endsWith(p.split('*')[1]))) {
      problem(stmt,'Expected an unambiguous named '+mod+' import')
      continue
    }
    accepted.add(stmt)
    for(const el of names.elements) constructors.set(symbol(el.name),expected)
  }
  function option(expr,ctor,key) {
    if(!expr)return
    const call=unwrap(expr)
    if(!ts.isNewExpression(call)||!ts.isIdentifier(call.expression)||
        constructors.get(symbol(call.expression))!==ctor||call.arguments?.length!==1)return
    const obj=unwrap(call.arguments[0])
    if(!ts.isObjectLiteralExpression(obj)||obj.properties.length!==1)return
    const prop=obj.properties[0]
    if(!ts.isPropertyAssignment(prop)||prop.name.text!==key)return
    accepted.add(call.expression)
    return prop.initializer
  }
  function define(n,handle) {
    const key=symbol(n.name)
    if(!key||handles.has(key)||n.parent.parent.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)){
      problem(n,'Ambiguous or exported Kysely handle')
      return
    }
    handles.set(key,handle)
    accepted.add(n.name)
  }
  const declarations=new Map()
  if(constructors.size) for(const file of files) walk(file,n=>{
    if(!isConst(n)||!ts.isIdentifier(n.name)||!n.initializer)return
    const dialect=option(n.initializer,'Kysely','dialect')
    if(dialect) {
      const database=sqlite.database(option(dialect,'SqliteDialect','database'))
      if(database)define(n,{database})
      else problem(n,'Kysely needs a local node:sqlite dialect with a literal database')
    }
    declarations.set(symbol(n.name),n)
  })
  const column=n=>valid(literal(n))
  const columns=n=>column(n)||ts.isArrayLiteralExpression(n)&&n.elements.length&&n.elements.every(column)
  function values(node,expression) {
    const n=unwrap(node)
    if(!ts.isObjectLiteralExpression(n)||!n.properties.length)return false
    return n.properties.every(p=>{
      if(!ts.isPropertyAssignment(p)&&!ts.isShorthandPropertyAssignment(p)||!valid(p.name.text))return false
      const v=ts.isShorthandPropertyAssignment(p)?p.name:unwrap(p.initializer)
      if(expression && ts.isCallExpression(v)&&ts.isIdentifier(v.expression)&&symbol(v.expression)===expression) {
        const [field,op,amount]=v.arguments
        return v.arguments.length===3 && column(field) && ['+','-','*','/'].includes(literal(op)) && scalar(amount)
      }
      return scalar(v)
    })
  }
  function step(handle,call,name) {
    const args=call.arguments, [a,b,c]=args
    if(handle.compiled)return
    if(handle.ready && name==='compile' && !args.length)return {...handle,compiled:true}
    if(!handle.table) {
      const op=tableOps.get(name), table=literal(a)
      if(op && args.length===1 && valid(table))
        return {...handle,table,op,kind:op==='select'?'read':'write',ready:op==='delete',origin:at(call.expression.name)}
      return
    }
    const {op,kind}=handle
    if(name==='where' && !['insert','replace'].includes(op) && args.length===3 && column(a) &&
        ['=','==','!=','<>','>','<','>=','<=','is','is not','like','not like'].includes(literal(b)) && scalar(c))return handle
    if(kind==='read') {
      if(name==='selectAll'&&!args.length || name==='select'&&args.length===1&&columns(a))return {...handle,ready:true}
      if(['limit','offset'].includes(name)&&args.length===1&&scalar(a))return handle
      if(name==='orderBy'&&column(a)&&(args.length===1||args.length===2&&['asc','desc'].includes(literal(b))))return handle
    } else {
      if(name==='returningAll'&&!args.length || name==='returning'&&args.length===1&&columns(a))return handle
      if(name==='set'&&args.length===1&&op==='update') {
        const v=unwrap(a)
        if(values(v))return {...handle,ready:true}
        if(ts.isArrowFunction(v)&&v.parameters.length===1&&ts.isIdentifier(v.parameters[0].name)&&!v.modifiers?.length
          && values(v.body,symbol(v.parameters[0].name)))return {...handle,ready:true}
      }
      if(name==='values'&&args.length===1&&['insert','replace'].includes(op) &&
          (values(a)||ts.isArrayLiteralExpression(a)&&a.elements.length&&a.elements.every(v=>values(v))))
        return {...handle,ready:true}
    }
  }
  // Reconstruct immutable builders in their lexical scope. A builder is
  // not a write. Only a supported execution terminal emits a table access.
  const resolving=new Set()
  const factories=new Map(),factoryBodies=new Set()
  function copy(n) {
    return ts.isObjectLiteralExpression(n) && n.properties.length===1 &&
      ts.isSpreadAssignment(n.properties[0]) ? n.properties[0].expression : undefined
  }
  function factory(n) {
    if(!ts.isCallExpression(n) || n.arguments.length || n.questionDotToken)return
    const name=unwrap(n.expression)
    if(ts.isIdentifier(name))return factories.get(symbol(name))
  }
  function builder(n,depth=0) {
    if(depth>80||!n)return
    n=unwrap(n)
    if(ts.isIdentifier(n)) {
      const key=symbol(n)
      if(handles.has(key))return handles.get(key)
      const decl=declarations.get(key)
      if(!decl || resolving.has(key))return
      resolving.add(key)
      const handle=builder(decl.initializer,depth+1)
      resolving.delete(key)
      if(handle)define(decl,handle)
      return handles.get(key)
    }
    const spread=copy(n)
    if(spread) {
      const h=builder(spread,depth+1)
      return h?.compiled?h:undefined
    }
    const made=factory(n)
    if(made)return made
    if(ts.isCallExpression(n)&&ts.isPropertyAccessExpression(n.expression)&&!n.questionDotToken&&!n.expression.questionDotToken) {
      const h=builder(n.expression.expression,depth+1)
      if(h)return step(h,n,n.expression.name.text)
    }
  }
  // A local zero-argument expression arrow can only return its builder.
  // Inspect every use of the function and attribute execution to the caller.
  // Exports, passed callbacks and dynamic receiver escapes still need review.
  for(const [key,d] of declarations) {
    const fn=unwrap(d.initializer)
    if(!ts.isArrowFunction(fn)||fn.parameters.length||fn.modifiers?.length||ts.isBlock(fn.body)||
        !ts.isBlock(d.parent.parent.parent))continue
    const handle=builder(fn.body)
    if(!handle?.table)continue
    factories.set(key,handle)
    factoryBodies.add(fn)
    accepted.add(d.name)
  }
  for(const d of declarations.values())builder(d.name)

  function execution(query,prop,from) {
    const {database,table,kind,op,origin}=query
    const proof={kind:'framework',detail:'Kysely · '+op+' '+table+' · '+prop.name.text,origin}
    tables.push({...at(prop.name),from,database,kind,table,method:op,proof})
  }

  function submitted(ref) {
    const call=ref.parent
    if(!ts.isCallExpression(call)||call.questionDotToken||call.arguments.length!==1||call.arguments[0]!==ref)return
    const prop=call.expression
    if(!ts.isPropertyAccessExpression(prop)||prop.questionDotToken||prop.name.text!=='executeQuery')return
    const client=builder(prop.expression)
    return client && !client.table
  }

  function inspect(n,from) {
    // Retain the unbound-client obligation for a declared Kysely handle
    // without an origin. Other clients use the shared table-slot checks,
    // including selectors that do not reference a table in this snapshot.
    const receiver=constructors.size && sdkReceiver(n,kyselyModules.get('kysely'),'Kysely')
    if(receiver && !builder(receiver))sqlite.queries.push({...at(n),from,unbound:true})
    if(!ts.isIdentifier(n)||accepted.has(n)||ts.isTypeReferenceNode(n.parent)||ts.isTypeQueryNode(n.parent))return
    const sym=symbol(n)
    if(constructors.has(sym)) {
      problem(n,'Dynamic or escaped Kysely constructor')
      return
    }
    let handle=handles.get(sym)
    let ref=outer(n)
    if(factories.has(sym)) {
      const call=ref.parent
      if(!ts.isCallExpression(call) || call.expression!==ref || !factory(call)) {
        problem(n,'Kysely builder factory escapes its local call')
        return
      }
      handle=factories.get(sym)
      ref=outer(call)
    }
    if(!handle)return
    while(true) {
      const prop=ref.parent
      if(factoryBodies.has(prop) && prop.body===ref)return
      if(handle.compiled && ts.isSpreadAssignment(prop) && copy(prop.parent)===ref) {
        ref=outer(prop.parent)
        continue
      }
      if(isConst(prop)&&prop.initializer===ref&&ts.isIdentifier(prop.name)&&handles.has(symbol(prop.name)))return
      // A discarded compile result has not reached SQLite. Executing it
      // later is separately attributed to the client, once per execution.
      if(handle.ready && submitted(ref))return
      if(handle.compiled && ts.isExpressionStatement(prop))return
      if(!ts.isPropertyAccessExpression(prop)||prop.expression!==ref||prop.questionDotToken)break
      const call=prop.parent,name=prop.name.text
      if(!ts.isCallExpression(call)||call.expression!==prop||call.questionDotToken)break
      if(!handle.table && name==='destroy'&&!call.arguments.length)return
      if(!handle.table && name==='executeQuery' && call.arguments.length===1) {
        const query=builder(call.arguments[0])
        if(query?.ready && query.database===handle.database)return execution(query,prop,from)
        break
      }
      if(terminals.has(name)&&handle.ready&&!handle.compiled&&!call.arguments.length)return execution(handle,prop,from)
      handle=step(handle,call,name)
      if(!handle)break
      ref=outer(call)
    }
    problem(n,'Dynamic query or escaped Kysely handle requires review')
  }
  return {accepted,inspect,tables}
}
