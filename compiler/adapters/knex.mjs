// Model the callable SQLite client, not methods sharing an ORM spelling.
// These declarations are virtual. No package, driver or plugin from a
// candidate repository is ever loaded by the compiler.
export const knexDeclaration='__invaria__/knex.d.ts'
export const knexDefinitions=`
type Cell = number|string|bigint|boolean|null
type Row = Record<string,Cell>
interface Plan extends PromiseLike<unknown> {
  toSQL():{sql:string,bindings:unknown[]}
  toQuery():string
  catch(fn:(error:unknown)=>unknown):Promise<unknown>
  finally(fn:()=>void):Promise<unknown>
}
interface Query extends Plan {
  where(row:Row):Query
  where(name:string,op:Cell,value?:Cell):Query
  whereIn(name:string,values:Cell[]):Query
  whereNotNull(name:string):Query
  whereNull(name:string):Query
  orderBy(name:string,order?:string):Query
  limit(value:number):Query
  offset(value:number):Query
  clone():Query
  select(...columns:(string|string[])[]):Query
  first(...columns:string[]):Query
  insert(values:Row|Row[]):Query
  update(values:Row):Query
  update(key:string,value:Cell):Query
  increment(name:string,amount?:number):Query
  decrement(name:string,amount?:number):Query
  del():Query
  delete():Query
  returning(columns:string|string[]):Query
}
export interface Knex {
  (table:string):Query
  table(table:string):Query
  from(table:string):Query
  raw(sql:string,bind?:Cell[]):Plan
  transaction<T>(run:(trx:Knex)=>Promise<T>):Promise<T>
  destroy():Promise<void>
}
export default function knex(options:{
  client:string,connection:{filename:string},useNullAsDefault?:boolean,pool?:{min:number,max:number}
}):Knex
`

const valid=name=>typeof name==='string' && /^[a-zA-Z_]\w*$/.test(name) && name!=='__proto__'
const comparators=new Set(['=','==','!=','<>','>','<','>=','<=','is','is not','like','not like'])
const mutation={update:'UPDATE',increment:'UPDATE',decrement:'UPDATE',del:'DELETE',delete:'DELETE',insert:'INSERT'}

export function knexBindings(ts,files,{symbol,at,walk,problem,isConst,outer,unwrap,literal,scalar,
    sqlite,checker,member,methodName,paths,dynamic}) {
  const accepted=new Set(),consumed=new Set(),reviewed=new Set(),fact=new Map(),tables=[]
  const constructors=new Set()
  const ambiguous=Object.keys(paths??{}).some(pattern=>{
    const [start,end]=pattern.split('*')
    return end===undefined ? pattern==='knex' : 'knex'.startsWith(start)&&'knex'.endsWith(end)
  })
  for(const file of files)for(const stmt of file.statements) {
    if(!ts.isImportDeclaration(stmt)||stmt.moduleSpecifier.text!=='knex')continue
    const clause=stmt.importClause, names=clause?.namedBindings
    // Knex 3's CommonJS build has no named "knex" export under Node ESM.
    if(ambiguous || !clause || stmt.attributes || names && (!ts.isNamedImports(names) ||
      !names.elements.every(e=> (e.propertyName??e.name).text==='Knex' && (clause.isTypeOnly||e.isTypeOnly) ||
        (e.propertyName??e.name).text==='default' && !clause.isTypeOnly && !e.isTypeOnly))) {
      problem(stmt,'Expected an unambiguous default Knex import')
      continue
    }
    accepted.add(stmt)
    if(clause.name && !clause.isTypeOnly)constructors.add(symbol(clause.name))
    for(const e of names?.elements??[])if((e.propertyName??e.name).text==='default')constructors.add(symbol(e.name))
  }

  // A type annotation can trigger review. It can never authenticate a driver.
  function inspect(n,from) {
    const use=fact.get(n)
    if(!use)return
    const {database,sql,table,method,site,origin,terminal}=use
    const detail='Knex · '+(sql?'raw':method+' '+table)+' · '+terminal
    const loc={...at(site),database,from,proof:{kind:'framework',detail,origin}}
    if(sql)sqlite.queries.push({...loc,sql,multi:false})
    else tables.push({...loc,table,method,kind:method==='SELECT'?'read':'write'})
  }
  function claimed(call,from,decl) {
    if(consumed.has(call))return true
    if(decl?.getSourceFile().fileName!==knexDeclaration)return false
    // A single unbound query should not generate another finding for
    // every chained filter. Nested arguments are visited independently.
    const fn=unwrap(call.expression),base=member(fn)?unwrap(fn.expression):fn
    if(!reviewed.has(base) && !(ts.isCallExpression(base) && !consumed.has(base) &&
        checker.getResolvedSignature(base)?.declaration?.getSourceFile().fileName===knexDeclaration))
      sqlite.queries.push({...at(call),from,unbound:true})
    return true
  }
  const callbacks=new Map()
  const adapter={accepted,inspect,claimed,tables,callbacks}
  if(!constructors.size)return adapter

  const uses=new Map(),queue=[],forwarded=new Map(),thisArgs=new Set(),invocations=[]
  for(const file of files)walk(file,n=>{
    if(ts.isCallExpression(n)&&!n.questionDotToken) {
      const f=dynamic.forwarded(n)
      if(f)invocations.push([n,f])
      return
    }
    if(!ts.isIdentifier(n))return
    const p=n.parent
    if(ts.isImportClause(p)||ts.isImportSpecifier(p)||ts.isTypeQueryNode(p)||ts.isTypeReferenceNode(p)||
       p.name===n && !ts.isShorthandPropertyAssignment(p) && !ts.isExportSpecifier(p))return
    const key=ts.isExportSpecifier(p)?checker.getExportSpecifierLocalTargetSymbol(p):symbol(n)
    if(!key)return
    if(constructors.has(key))queue.push([n,{factory:true}])
    if(!uses.has(key))uses.set(key,[])
    uses.get(key).push(n)
  })
  function methodOf(f) {
    if(f.access)return f.access
    if(!ts.isIdentifier(f.fn))return
    const key=symbol(f.fn),d=key?.valueDeclaration
    if(!d || !isConst(d)||!d.initializer||!ts.isIdentifier(d.name)||d.parent.parent.modifiers?.length||
        uses.get(key)?.length!==1)return
    const fn=unwrap(d.initializer)
    return dynamic.reflected(fn) ?? (member(fn)&&!fn.questionDotToken?
      {receiver:unwrap(fn.expression),name:methodName(fn)}:undefined)
  }
  for(const [call,f] of invocations) {
    // Only a fixed vector and the same receiver can transport a method.
    // A detached method may flow through a single-use const binding.
    const access=methodOf(f)
    if(!access||!ts.isIdentifier(access.receiver)||!ts.isIdentifier(f.obj)||
        symbol(access.receiver)!==symbol(f.obj)||!['raw','table','from'].includes(access.name))continue
    const arg=call.arguments[f.apply?2:1]
    const direct=!f.apply&&methodName(f.expr)==='call'
    const args=direct?call.arguments.slice(1):
      call.arguments.length===(f.apply?3:2)&&arg&&ts.isArrayLiteralExpression(arg)?arg.elements:null
    if(!args||args.some(ts.isSpreadElement))continue
    forwarded.set(access.receiver,{call,name:access.name,args})
    thisArgs.add(f.obj)
  }
  function options(expr,keys) {
    if(!expr)return
    const obj=unwrap(expr),values=Object.create(null)
    if(!ts.isObjectLiteralExpression(obj))return
    for(const p of obj.properties) {
      if(!ts.isPropertyAssignment(p)||!keys.includes(p.name.text)||Object.hasOwn(values,p.name.text))return
      values[p.name.text]=unwrap(p.initializer)
    }
    return values
  }
  function connection(call) {
    if(call.arguments.length!==1)return
    const opts=options(call.arguments[0],['client','connection','useNullAsDefault','pool'])
    if(!opts||!['better-sqlite3','sqlite3'].includes(literal(opts.client)))return
    if(opts.useNullAsDefault && ![ts.SyntaxKind.TrueKeyword,ts.SyntaxKind.FalseKeyword].includes(opts.useNullAsDefault.kind))return
    if(opts.pool) {
      const bounds=options(opts.pool,['min','max'])
      if(!bounds?.min||!bounds.max||!ts.isNumericLiteral(bounds.min)||!ts.isNumericLiteral(bounds.max))return
    }
    const db=literal(options(opts.connection,['filename'])?.filename)
    if(db && /^(?:\.\/)?[\w-]+\.(db|sqlite3?)$/.test(db))return {database:db.replace(/^\.\//,'')}
  }
  const column=n=>valid(literal(n))
  const fields=n=>column(n)||n && ts.isArrayLiteralExpression(n) && n.elements.length && n.elements.every(column)
  const row=n=>{
    if(!n)return false
    const obj=unwrap(n)
    return ts.isObjectLiteralExpression(obj) && obj.properties.length && obj.properties.every(p=>
      (ts.isShorthandPropertyAssignment(p)||ts.isPropertyAssignment(p)) && valid(p.name.text) &&
      scalar(ts.isShorthandPropertyAssignment(p)?p.name:p.initializer))
  }
  const values=n=>n && ts.isArrayLiteralExpression(n)&&n.elements.every(v=>scalar(v))
  function open(h,name,call,site) {
    const args=call.arguments,[a,b]=args
    const value=literal(a)
    if(name==='raw' && value && !/(\?\?|\\\?)/.test(value) &&
       (args.length===1&&!value.includes('?') ||
        args.length===2&&values(b)&&value.split('?').length-1===b.elements.length))
      return {...h,sql:value,origin:at(a),site}
    if((name===''||name==='table'||name==='from')&&args.length===1&&value) {
      const table=value.replace(/^main\./i,'')
      if(valid(table))return {...h,table,origin:at(a),method:'SELECT',site}
    }
  }
  function step(h,name,call,site) {
    if(h.sql)return
    const args=call.arguments, [a,b,c]=args,size=args.length
    if(name==='clone'&&!size)return h
    if(name==='where' && (size===1&&row(a)||column(a)&&(
        size===2&&scalar(b)||size===3&&comparators.has(literal(b))&&scalar(c))))return h
    if(name==='whereIn'&&size===2&&column(a)&&values(b))return h
    if(['whereNotNull','whereNull'].includes(name)&&size===1&&column(a))return h
    if(name==='returning' && size===1 && fields(a) && h.method!=='SELECT')return h
    if(h.method!=='SELECT')return
    if(name==='orderBy'&&column(a)&&(size===1||size===2&&['asc','desc'].includes(literal(b))))return h
    if((name==='limit'||name==='offset')&&size===1&&scalar(a))return h
    if((name==='select'||name==='first')&&args.every(n=>fields(n)||literal(n)==='*'))return {...h,site}
    if(name==='update' && (size===1&&row(a) || size===2&&column(a)&&scalar(b)) ||
       name==='insert' && size===1 && (row(a)||ts.isArrayLiteralExpression(a)&&a.elements.length&&a.elements.every(row)) ||
       (name==='delete'||name==='del')&&!size ||
       (name==='increment'||name==='decrement') && column(a) && (size===1||size===2&&scalar(b)))
      return {...h,method:mutation[name],site}
  }
  function returnedAsync(n) {
    if(ts.isReturnStatement(n.parent)) {
      while(n && !ts.isFunctionLike(n))n=n.parent
    }else if(ts.isArrowFunction(n.parent)&&n.parent.body===n)n=n.parent
    else return false
    return !n?.asteriskToken && n?.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword)
  }
  // A transaction invokes this inline callback with a connection to the
  // same database. Do not use a callback's parameter annotation as evidence.
  function transaction(call,site,h) {
    if(call.arguments.length!==1)return
    const fn=unwrap(call.arguments[0])
    if(!ts.isArrowFunction(fn)&&!ts.isFunctionExpression(fn) || fn.asteriskToken || fn.name ||
        fn.parameters.length!==1 || !fn.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword))return
    const param=fn.parameters[0]
    if(!ts.isIdentifier(param.name)||param.dotDotDotToken||param.initializer)return
    const key=symbol(param.name)
    if(!key)return
    const refs=uses.get(key)??[]
    if(refs.some(n=>ts.isWriteAccess(outer(n))))return
    callbacks.set(fn,{...at(site),proof:{kind:'framework',detail:'Knex · transaction',origin:at(param.name)}})
    for(const use of refs)queue.push([use,h])
    return true
  }
  // Knex builders are mutable thenables. Require linear ownership through
  // every builder alias. A .toSQL(), an unused draft or a discarded chain
  // produces no effect. Execution belongs to the function consuming it.
  const bound=new Set()
  for(const [start,initial] of queue) {
    let ref=outer(start),h=initial
    if(h.database&&!h.sql&&!h.table) {
      if(thisArgs.has(start))continue
      const f=forwarded.get(start)
      if(f) {
        consumed.add(f.call)
        h=open(h,f.name,{arguments:f.args},f.call)
        if(!h) {
          reviewed.add(f.call)
          problem(f.call,'Dynamic Knex invocation requires review')
          continue
        }
        ref=outer(f.call)
      }
    }
    while(true) {
      const p=ref.parent
      const plan=h.sql||h.table
      if(isConst(p)&&p.initializer===ref&&ts.isIdentifier(p.name)&&
         !p.parent.parent.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)) {
        const key=symbol(p.name),refs=uses.get(key)??[]
        if(!key||bound.has(key)||plan&&refs.length>1) {
          problem(p,'Aliased or reused mutable Knex builder requires review')
          for(const use of refs)reviewed.add(use)
          break
        }
        bound.add(key)
        for(const use of refs)queue.push([use,plan?{...h,site:use}:h])
        break
      }
      if(plan) {
        if(ts.isExpressionStatement(p))break
        const promise=dynamic.promiseConsumer(ref)
        if(ts.isAwaitExpression(p)||promise||returnedAsync(ref)) {
          fact.set(ref,{...h,terminal:promise||(ts.isAwaitExpression(p)?'await':'async return')})
          break
        }
      }
      const property=member(p)&&p.expression===ref&&!p.questionDotToken
      const name=property?methodName(p):'',callee=property?outer(p):ref
      const call=callee.parent
      const site=property?p.name??p.argumentExpression:ref
      if(!ts.isCallExpression(call)||call.expression!==callee||call.questionDotToken||
         property&&!name||h.factory&&property||plan&&!property) {
        problem(ref,'Unresolved Knex receiver or escaped query requires review')
        break
      }
      consumed.add(call)
      if(plan && ['then','catch','finally'].includes(name)) {
        fact.set(call,{...h,terminal:name})
        break
      }
      if(!call.arguments.length && (plan && ['toSQL','toQuery','toString'].includes(name) ||
        !plan && !h.factory && name==='destroy'))break
      if(!plan && !h.factory && name==='transaction' && transaction(call,site,h))break
      h=h.factory?connection(call):plan?step(h,name,call,site):open(h,name,call,site)
      if(!h) {
        reviewed.add(call)
        problem(site,'Dynamic Knex connection, table, SQL or query requires review')
        break
      }
      ref=outer(call)
    }
  }
  return adapter
}
