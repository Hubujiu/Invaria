// Deliberately narrow, virtual declarations. Imports and const bindings prove
// identities. A type or a method name alone cannot establish a database client.
import {builderUses,returnedAsync,transactionCallback} from './sqlite-builders.mjs'

const node='drizzle-orm/node-sqlite',better='drizzle-orm/better-sqlite3'
export const drizzleModules=new Map([node,better,'drizzle-orm/sqlite-core','drizzle-orm'].map((m,i)=>
  [m,'__invaria__/drizzle-'+i+'.d.ts']))
const driver=name=>`
interface Lazy extends PromiseLike<unknown> {
  catch(fn:(error:unknown)=>unknown):Promise<unknown>
  finally(fn:()=>void):Promise<unknown>
}
interface Result extends Lazy {sync():unknown}
interface Prepared {
  run():unknown
  get():Record<string,unknown>|undefined
  all():Record<string,unknown>[]
  values():unknown[][]
  execute():Result
}
interface Query extends Lazy {
  from(table:object):Query
  set(row:object):Query
  where(predicate:unknown):Query
  limit(n:number):Query
  offset(n:number):Query
  values(rows:object|object[]):Query
  values():unknown[][]
  onConflictDoNothing(opts?:object):Query
  onConflictDoUpdate(opts:object):Query
  returning(fields?:object):Query
  toSQL():{sql:string,params:unknown[]}
  prepare():Prepared
  execute():Promise<unknown>
  run():unknown
  get():Record<string,unknown>|undefined
  all():Record<string,unknown>[]
}
export interface ${name} {
  $client:{
    close():void
    exec(query:string):void
    prepare(query:string):{run(...args:unknown[]):unknown;get(...args:unknown[]):unknown;all(...args:unknown[]):unknown[]}
  }
  transaction<T>(fn:(tx:${name}&{rollback():never})=>T):T
  select(fields?:object):Query
  update(table:object):Query
  insert(table:object):Query
  delete(table:object):Query
  run(query:string|object):unknown
  all(query:string|object):unknown[]
  get(query:string|object):unknown
  values(query:string|object):unknown[][]
}
export function drizzle(connection:string|object):${name}
`
const comparisons=['eq','ne','gt','gte','lt','lte']
const types=['integer','text','real','blob','numeric']
export const drizzleDeclarations=new Map([
  [drizzleModules.get(node),driver('NodeSQLiteDatabase')],
  [drizzleModules.get(better),driver('BetterSQLite3Database')],
  [drizzleModules.get('drizzle-orm/sqlite-core'),`
    interface Column {primaryKey():Column;notNull():Column;default(v:unknown):Column}
    export function sqliteTable<T extends Record<string,Column>>(name:string,fields:T):T
    ${types.map(t=>'export function '+t+'(name?:string):Column').join('\n')}
  `],
  [drizzleModules.get('drizzle-orm'),`
    export const sql:{(parts:TemplateStringsArray,...args:unknown[]):object;raw(text:string):object}
    ${comparisons.map(c=>'export function '+c+'(field:object,value:unknown):object').join('\n')}
    export function and(...conditions:object[]):object
    export function or(...conditions:object[]):object
  `]
])
const drivers=new Set([drizzleModules.get(node),drizzleModules.get(better)])
const valid=s=>typeof s==='string'&&/^[A-Za-z_]\w*$/.test(s)&&s!=='__proto__'
const terminals=['run','get','all','values']
const consumers=['then','catch','finally']
const commands=['update','delete','insert']

export function drizzleBindings(ts,files,env){
  const {symbol,at,problem,isConst,outer,unwrap,literal,scalar,sqlite,member,methodName,paths,dynamic}=env
  const accepted=new Set(),imports=new Map(),callbacks=new Map(),tables=[]
  const consumed=new Set(),effects=new Map()
  function inspect(n,from){
    const h=effects.get(n)
    if(!h)return
    const {database,method,table,origin,site,terminal,sql,templateParameters}=h
    const detail='Drizzle · '+(sql?'SQL':method+' '+table)+' · '+terminal
    const loc={...at(site),database,from,proof:{kind:'framework',detail,origin}}
    if(sql)sqlite.queries.push({...loc,sql,multi:!!h.multi,templateParameters})
    else tables.push({...loc,table,method,kind:method==='SELECT'?'read':'write'})
  }
  function claimed(call,decl){
    if(consumed.has(call))return true
    if(!drivers.has(decl?.getSourceFile().fileName))return false
    // An injected or escaped driver must not silently fulfill a declaration.
    const expr=unwrap(call.expression)
    const receiver=member(expr)&&unwrap(expr.expression)
    if(!receiver||!ts.isCallExpression(receiver)||
       !drivers.has(env.checker.getResolvedSignature(receiver)?.declaration?.getSourceFile().fileName))
      problem(call,'Unverified Drizzle receiver or operation')
    return true
  }
  const adapter={accepted,callbacks,inspect,claimed,tables}
  for(const f of files)for(const stmt of f.statements){
    if(!ts.isImportDeclaration(stmt))continue
    const mod=stmt.moduleSpecifier.text
    if(!drizzleModules.has(mod))continue
    const clause=stmt.importClause,names=clause?.namedBindings
    if(!names||!ts.isNamedImports(names)||clause.name||stmt.attributes||
      Object.keys(paths??{}).some(p=>p===mod||p.includes('*')&&mod.startsWith(p.split('*')[0])&&mod.endsWith(p.split('*')[1]))) {
      problem(stmt,'Expected an unambiguous named Drizzle import')
      continue
    }
    accepted.add(stmt)
    for(const e of names.elements)if(!clause.isTypeOnly&&!e.isTypeOnly)
      imports.set(symbol(e.name),{mod,name:(e.propertyName??e.name).text})
  }
  if(!imports.size)return adapter
  const {uses,forwarded,thisArgs}=builderUses(ts,files,env,[...commands,'select'])
  const imported=n=>n&&ts.isIdentifier(n)?imports.get(symbol(n))?.name:undefined
  function fields(n,shorthand=false){
    if(!n||!ts.isObjectLiteralExpression(unwrap(n)))return
    const result=new Map()
    for(const p of unwrap(n).properties){
      if(!ts.isPropertyAssignment(p)&&!(shorthand&&ts.isShorthandPropertyAssignment(p))||
          !valid(p.name.text)||result.has(p.name.text))return
      result.set(p.name.text,ts.isPropertyAssignment(p)?p.initializer:p.name)
    }
    return result
  }
  function connect(call,factory){
    if(call.arguments.length!==1)return
    let arg=unwrap(call.arguments[0])
    const opts=fields(arg,true)
    if(opts){
      if(opts.size!==1)return
      if(opts.has('client')&&factory===node)return sqlite.database(opts.get('client'))
      if(!opts.has('connection'))return
      arg=unwrap(opts.get('connection'))
      const nested=fields(arg,true)
      if(nested)arg=nested.size===1?nested.get(factory===node?'path':'source'):undefined
    }
    const value=literal(arg)
    if(value&&/^(?:\.\/)?[\w-]+\.(db|sqlite3?)$/.test(value))return value.replace(/^\.\//,'')
  }
  function definition(expr,key){
    let n=unwrap(expr)
    while(ts.isCallExpression(n)&&member(n.expression)){
      const name=methodName(n.expression)
      if(n.questionDotToken||n.expression.questionDotToken||
          !(name==='default'&&n.arguments.length===1&&scalar(n.arguments[0])||
            ['notNull','primaryKey'].includes(name)&&!n.arguments.length))return
      n=unwrap(n.expression.expression)
    }
    if(!ts.isCallExpression(n)||!types.includes(imported(n.expression))||n.arguments.length>1||n.questionDotToken)return
    return n.arguments.length?literal(n.arguments[0]):key
  }
  // Resolve named imports and const table aliases by symbol. Only the table
  // factory's physical name, never the TypeScript variable name, is linked.
  const schemas=new Map(),allowed=new Set()
  function schema(key,depth=0){
    if(!key||depth>32)return
    if(schemas.has(key))return schemas.get(key)
    schemas.set(key,undefined)
    const d=key.valueDeclaration
    if(!d||!isConst(d)||!ts.isIdentifier(d.name)||!d.initializer)return
    const n=unwrap(d.initializer)
    if(ts.isIdentifier(n)){
      const table=schema(symbol(n),depth+1)
      if(table){schemas.set(key,table);allowed.add(n)}
      return table
    }
    if(!ts.isCallExpression(n)||imported(n.expression)!=='sqliteTable'||n.arguments.length!==2||n.questionDotToken)return
    const [first,data]=n.arguments,table=literal(first),columns=fields(data)
    if(!valid(table)||!columns?.size)return
    for(const [id,expr] of columns){
      const name=definition(expr,id)
      if(!valid(name))return
      columns.set(id,name)
    }
    const result={table,origin:at(first),columns}
    schemas.set(key,result)
    return result
  }
  const tablesByUse=new Map()
  const queue=[]
  for(const [key,refs] of uses){
    const imp=imports.get(key)
    if(imp?.name==='drizzle'&&[node,better].includes(imp.mod))
      for(const n of refs)queue.push([n,{factory:imp.mod}])
    const table=schema(key)
    if(table)for(const n of refs)tablesByUse.set(n,table)
  }
  function source(n){
    if(!n)return
    const expr=unwrap(n),table=tablesByUse.get(expr)
    if(table)allowed.add(expr)
    return table
  }
  function column(n,table){
    if(!n)return
    const expr=unwrap(n)
    if(!member(expr)||expr.questionDotToken)return
    const info=source(expr.expression),name=methodName(expr)
    if(info&&(!table||table===info)&&info.columns.has(name))return {info,name:info.columns.get(name)}
  }
  function selected(n,table){
    const obj=fields(n)
    if(!obj?.size)return
    for(const v of obj.values()){
      table=column(v,table)?.info
      if(!table)return
    }
    return table
  }
  function predicate(n,table,depth=0){
    if(depth>20||!ts.isCallExpression(n)||n.questionDotToken)return false
    const fn=imported(n.expression),args=n.arguments
    if(fn==='and'||fn==='or')return args.length&&args.every(x=>predicate(x,table,depth+1))
    return comparisons.includes(fn)&&args.length===2&&column(args[0],table)&&scalar(args[1])
  }
  function formula(n,table){
    if(!ts.isTaggedTemplateExpression(n)||imported(n.tag)!=='sql'||!ts.isTemplateExpression(n.template))return false
    const {head,templateSpans:spans}=n.template
    if(head.text.trim()||spans.length!==2||!column(spans[0].expression,table)||
      !/^[+-]$/.test(spans[0].literal.text.trim())||!scalar(spans[1].expression)||spans[1].literal.text.trim())return false
    accepted.add(n)
    return true
  }
  function row(n,table){
    const obj=fields(n,true)
    return obj?.size&&[...obj].every(([key,v])=>table.columns.has(key)&&(scalar(v)||formula(unwrap(v),table)))
  }
  function raw(n){
    const expr=unwrap(n)
    function fragment(v){
      return ts.isCallExpression(v)&&member(v.expression)&&methodName(v.expression)==='raw'&&
        imported(v.expression.expression)==='sql'&&v.arguments.length===1
    }
    if(ts.isTaggedTemplateExpression(expr)&&imported(expr.tag)==='sql'){
      // The enclosing Drizzle operation owns this tag's diagnostic even
      // when a fragment cannot be parsed. Leave nested calls independent.
      accepted.add(expr)
      const t=expr.template,spans=ts.isTemplateExpression(t)?t.templateSpans:[]
      if(spans.length>256||[spans.length?t.head:t,...spans.map(s=>s.literal)]
        .some(p=>p.templateFlags&ts.TokenFlags.ContainsInvalidEscape))return
      let sql=spans.length?t.head.text:t.text,templateParameters=0
      for(const span of spans){
        const table=source(span.expression)
        if(table)sql+='"'+table.table+'"'
        else if(scalar(span.expression)){sql+='?';templateParameters++}
        else {
          const value=unwrap(span.expression)
          if(fragment(value))consumed.add(value)
          return
        }
        sql+=span.literal.text
      }
      if(!sql.trim()||sql.length>262144||sql.includes('\0')||sql.split('?').length-1!==templateParameters)return
      return {sql,templateParameters}
    }
    const rawFragment=fragment(expr)
    if(rawFragment)consumed.add(expr)
    const value=literal(rawFragment?expr.arguments[0]:expr)
    if(value?.trim())return {sql:value}
  }
  function plan(h,name,call,site){
    const args=call.arguments,[a]=args
    if(h.prepared||h.pending)return
    if(!h.method){
      if(name==='select'){
        const selection=a&&selected(a)
        if(!args.length||args.length===1&&selection)return {...h,method:'SELECT',selection,site}
      }
      if(commands.includes(name)&&args.length===1){
        const info=source(a)
        if(info)return {...h,info,table:info.table,origin:info.origin,method:name.toUpperCase(),ready:name==='delete',site}
      }
      return
    }
    if(!h.table){
      const info=name==='from'&&args.length===1&&source(a)
      if(info&&(!h.selection||info===h.selection))return {...h,info,table:info.table,origin:info.origin,ready:true}
      return
    }
    if(!h.ready&&args.length===1){
      if(h.method==='UPDATE'&&name==='set'&&row(a,h.info))return {...h,ready:true}
      if(h.method==='INSERT'&&name==='values'&&(row(a,h.info)||
        ts.isArrayLiteralExpression(a)&&a.elements.length&&a.elements.every(item=>row(item,h.info))))return {...h,ready:true}
    }
    if(!h.ready)return
    if(name==='prepare'&&!args.length)return {...h,prepared:true}
    if(name==='where'&&h.method!=='INSERT'&&args.length===1&&predicate(a,h.info))return h
    if(name==='returning'&&h.method!=='SELECT'&&(!args.length||args.length===1&&selected(a,h.info)))return h
    if(h.method==='SELECT'&&['limit','offset'].includes(name)&&args.length===1&&scalar(a))return h
    if(h.method==='INSERT'){
      if(name==='onConflictDoNothing'&&!args.length)return h
      if(name==='onConflictDoUpdate'&&args.length===1){
        const opts=fields(a)
        if(opts?.size===2&&column(opts.get('target'),h.info)&&row(opts.get('set'),h.info))return h
      }
    }
  }
  function assimilation(ref){
    return dynamic.promiseConsumer(ref)||(ts.isAwaitExpression(ref.parent)?'await':returnedAsync(ts,ref)&&'async return')
  }
  function safeReuse(n,h){
    const ref=outer(n),prop=ref.parent
    // Drizzle's QueryPromise calls execute() on each assimilation. It
    // does not cache the first submission as an ordinary Promise would.
    if(assimilation(ref))return true
    if(!member(prop)||prop.questionDotToken||prop.expression!==ref)return false
    const expr=outer(prop),call=expr.parent,name=methodName(prop)
    if(!ts.isCallExpression(call)||call.expression!==expr||call.questionDotToken)return false
    // A discarded predicate setter can narrow a query but it cannot change
    // the physical target, verb or whether a later terminal submits it.
    if(name==='where'&&ts.isExpressionStatement(outer(call).parent))
      return plan(h,name,call)===h
    return consumers.includes(name)||[...terminals,'execute','toSQL'].includes(name)&&!call.arguments.length
  }
  function reviewedChain(call){
    // Report a computed receiver once. This walks only the receiver
    // spine, never the separate calls nested inside argument expressions.
    while(ts.isCallExpression(call)){
      consumed.add(call)
      for(const arg of call.arguments)source(arg)
      const ref=outer(call),prop=ref.parent
      if(!member(prop)||prop.expression!==ref)return
      const expr=outer(prop)
      call=expr.parent
      if(call.expression!==expr)return
    }
  }
  // Query builders are lazy thenables. Prepared.execute on these sync
  // drivers adds another lazy result, consumed by .sync() or assimilation.
  const bound=new Set()
  for(const [start,initial] of queue){
    let ref=outer(start),h=initial
    if(h.database&&!h.method&&!h.driver){
      const f=forwarded.get(start)
      if(thisArgs.has(start))continue
      if(f){
        consumed.add(f.call)
        h=plan(h,f.name,{arguments:f.args},f.call)
        if(!h){problem(f.call,'Dynamic Drizzle forwarding requires review');continue}
        ref=outer(f.call)
      }
    }
    for(;;){
      const p=ref.parent
      if(isConst(p)&&p.initializer===ref&&ts.isIdentifier(p.name)&&
         !p.parent.parent.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)){
        const key=symbol(p.name),refs=uses.get(key)??[]
        if(!key||bound.has(key)||h.method&&!h.prepared&&refs.length>1&&!(h.ready&&refs.every(n=>safeReuse(n,h)))){
          problem(p,'Aliased or reused Drizzle plan requires review')
          break
        }
        bound.add(key)
        for(const use of refs)queue.push([use,h.method?{...h,site:use}:h])
        break
      }
      if((h.method||h.driver&&h.sql)&&ts.isExpressionStatement(p))break
      const thenable=h.ready&&(!h.prepared||h.pending)
      const terminal=thenable&&assimilation(ref)
      if(terminal){
        effects.set(ref,{...h,terminal})
        break
      }
      const access=member(p)&&p.expression===ref&&!p.questionDotToken
      const name=access?methodName(p):'',callee=access?outer(p):ref
      const call=callee.parent
      const site=access?p.name??p.argumentExpression:ref
      if(!h.factory&&!h.method&&!h.tx&&!h.driver&&name==='$client'){
        h={...h,driver:true}
        ref=callee
        continue
      }
      if(!ts.isCallExpression(call)||call.expression!==callee||call.questionDotToken||
          h.factory&&access||!h.factory&&!name){
        if(access&&ts.isCallExpression(call)&&call.expression===callee)reviewedChain(call)
        problem(ref,'Escaped or unresolved Drizzle receiver')
        break
      }
      consumed.add(call)
      if(h.factory){
        const database=connect(call,h.factory)
        h=database?{database}:undefined
      }else if(h.driver){
        accepted.add(call)
        if(!h.sql&&name==='close'&&!call.arguments.length)break
        const sql=call.arguments.length===1&&literal(call.arguments[0])
        if(!h.sql&&sql&&name==='prepare')h={...h,sql,origin:at(call.arguments[0])}
        else if(!h.sql&&sql&&name==='exec'){
          effects.set(call,{...h,sql,multi:true,origin:at(call.arguments[0]),site,terminal:'$client.exec'})
          break
        }else if(h.sql&&['get','all','run'].includes(name)&&call.arguments.every(n=>scalar(n))){
          effects.set(call,{...h,site,terminal:'$client.'+name})
          break
        }else h=undefined
      }else if(!h.method&&name==='transaction'){
        const cb=transactionCallback(ts,call,false,uses,env)
        if(!cb){problem(site,'Unresolved Drizzle transaction');break}
        callbacks.set(cb.fn,{...at(site),proof:{kind:'framework',detail:'Drizzle · transaction',origin:at(cb.param.name)}})
        for(const use of cb.refs)queue.push([use,{...h,tx:true}])
        break
      }else if(h.tx&&!h.method&&name==='rollback'&&!call.arguments.length)break
      else if(!h.method&&terminals.includes(name)&&call.arguments.length===1){
        const query=raw(call.arguments[0])
        if(query)effects.set(call,{...h,...query,site,origin:at(call.arguments[0]),terminal:name})
        else problem(site,'Dynamic Drizzle SQL requires review')
        break
      }else if(h.ready&&!h.prepared&&name==='toSQL'&&!call.arguments.length)break
      else if(h.prepared&&!h.pending&&name==='execute'&&!call.arguments.length)h={...h,pending:true,site}
      else if(thenable&&consumers.includes(name)||h.ready&&!call.arguments.length&&
          (h.pending?name==='sync':terminals.includes(name)||name==='execute')){
        effects.set(call,{...h,site,terminal:name})
        break
      }else h=plan(h,name,call,site)
      if(!h){problem(site,'Dynamic Drizzle connection, table, query or operation requires review');break}
      ref=outer(call)
    }
  }
  for(const n of tablesByUse.keys())if(!allowed.has(n)&&!ts.isExportSpecifier(n.parent))
    problem(n,'Unresolved Drizzle schema use requires review')
  return adapter
}
