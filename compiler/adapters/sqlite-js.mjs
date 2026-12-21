// Narrow virtual declarations for node:sqlite. TypeScript never resolves this
// module from a host package. Omitted APIs must produce a compiler diagnostic.
export const sqliteDeclaration='__invaria__/node-sqlite.d.ts'
export const sqliteDefinitions=`
type Cell = string | number | bigint | Uint8Array | null
interface StatementSync {
  all(...args: Cell[]): Record<string, Cell>[]
  get(...args: Cell[]): Record<string, Cell> | undefined
  run(...args: Cell[]): { changes: number | bigint, lastInsertRowid: number | bigint }
}
interface SQLTagStore {
  run(parts: TemplateStringsArray, ...args: Cell[]): { changes: number | bigint, lastInsertRowid: number | bigint }
  all(parts: TemplateStringsArray, ...args: Cell[]): Record<string, Cell>[]
  get(parts: TemplateStringsArray, ...args: Cell[]): Record<string, Cell> | undefined
  iterate(parts: TemplateStringsArray, ...args: Cell[]): IterableIterator<Record<string, Cell>>
  clear(): void
  readonly size: number
  readonly capacity: number
}
export class DatabaseSync {
  constructor(file:string)
  exec(sql:string): void
  prepare(sql:string): StatementSync
  createTagStore(maxSize?:number): SQLTagStore
  close(): void
}`

// The native store uses cooked JS segments and binds values separately.
// A client with the same method spelling gets only a review hint. Never
// expand a substitution as a table name, fragment or evaluated expression.
function templateSQL(ts,template) {
  const spans=ts.isTemplateExpression(template)?template.templateSpans:[]
  const parts=ts.isTemplateExpression(template)?[template.head,...spans.map(s=>s.literal)]:[template]
  if(spans.length>256 || parts.some(p=>p.templateFlags & ts.TokenFlags.ContainsInvalidEscape))return
  const sql=parts.map(p=>p.text).join('?')
  if(!sql.trim() || sql.includes('\0') || sql.length>262144)return
  return {sql,templateParameters:spans.length}
}
const nativeTags=new Set(['all','get','run','iterate'])
const opaqueTags=new Set([...nativeTags,'sql','raw','query','execute','$queryraw','$executeraw'])

export function sqliteBindings(ts,files,{symbol,at,walk,problem,isConst,outer,unwrap,checker,program,member,methodName,literal:constant,sdkReceiver}) {
  const accepted=new Set(), constructors=new Set(), handles=new Map(), queries=[]
  const cursors=new Map()
  const literal=n=>n && ts.isStringLiteralLike(n)?n.text:constant(n)
  const method=(expr,name)=>ts.isPropertyAccessExpression(expr) && expr.name.text===name
  const register=(n,handle)=>{
    if(!ts.isIdentifier(n.name))return
    const key=symbol(n.name)
    if(!key || handles.has(key)) {
      problem(n,'Ambiguous SQLite handle')
      return
    }
    handles.set(key,handle)
    accepted.add(n.name)
    if(n.parent.parent.modifiers?.some(x=>x.kind===ts.SyntaxKind.ExportKeyword))
      problem(n,'Exported SQLite handle requires review')
  }
  const active=[]
  function database(n) {
    if (!n) return
    const value=unwrap(n)
    if(ts.isIdentifier(value)) {
      const handle=handles.get(symbol(value))
      if(handle && !handle.store && handle.sql===undefined) {
        accepted.add(value)
        return handle.database
      }
    }
    if(!ts.isNewExpression(value)||!ts.isIdentifier(value.expression)||!constructors.has(symbol(value.expression)))return
    const file=value.arguments?.length===1?literal(value.arguments[0]):undefined
    if(!file||!/^(?:\.\/)?[\w-]+\.(db|sqlite3?)$/.test(file))return
    accepted.add(value.expression)
    return file.replace(/^\.\//,'')
  }
  for(const file of files) {
    for(const stmt of file.statements) {
      if(!ts.isImportDeclaration(stmt)||literal(stmt.moduleSpecifier)!=='node:sqlite')continue
      const clause=stmt.importClause
      const items=clause?.namedBindings
      if(!clause || clause.name || !items || !ts.isNamedImports(items) ||
          !items.elements.length || !items.elements.every(e=>(e.propertyName??e.name).text==='DatabaseSync')) {
        problem(stmt,'Expected a named node:sqlite DatabaseSync import')
        continue
      }
      accepted.add(stmt)
      for(const e of items.elements) constructors.add(symbol(e.name))
      active.push(file)
    }
  }
  for(const file of new Set(active)) {
    walk(file,n=>{
      if(!isConst(n)||!n.initializer||!ts.isIdentifier(n.name))return
      const call=unwrap(n.initializer)
      if(!ts.isNewExpression(call)||!ts.isIdentifier(call.expression)||!constructors.has(symbol(call.expression)))return
      const fileName=database(call)
      if(fileName)register(n,{database:fileName})
    })
    walk(file,n=>{
      if(!isConst(n)||!n.initializer||!ts.isIdentifier(n.name))return
      const call=unwrap(n.initializer)
      if(ts.isIdentifier(call)){
        const other=handles.get(symbol(call))
        if(other){
          register(n,other)
          accepted.add(call)
        }
        return
      }
      if(ts.isTaggedTemplateExpression(call) && method(unwrap(call.tag),'iterate') &&
        !n.parent.parent.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)){
        const key=symbol(n.name)
        if(key)cursors.set(key,{decl:n,refs:[]})
        return
      }
      if(!ts.isCallExpression(call))return
      const store=method(call.expression,'createTagStore')
      if(!store&&!method(call.expression,'prepare'))return
      const obj=call.expression.expression,handle=handles.get(symbol(obj))
      if(!ts.isIdentifier(obj)||!handle||handle.store||handle.sql!==undefined)return
      if(store){
        const [capacity]=call.arguments
        if(call.arguments.length && (call.arguments.length!==1 || !ts.isNumericLiteral(capacity) ||
           !Number.isSafeInteger(+capacity.text) || +capacity.text<1 || +capacity.text>32768))return
        register(n,{...handle,store:call})
        accepted.add(obj)
        return
      }
      const sql=call.arguments.length===1?literal(call.arguments[0]):undefined
      if(!sql)return
      register(n,{...handle,sql})
      accepted.add(obj)
    })
    if(cursors.size)walk(file,n=>{
      if(!ts.isIdentifier(n))return
      const cursor=cursors.get(symbol(n))
      if(cursor && cursor.decl.name!==n && cursor.refs.length<=32)cursor.refs.push(n)
    })
  }
  function step(iterator) {
    let value=outer(iterator)
    if(isConst(value.parent)) {
      const cursor=cursors.get(symbol(value.parent.name))
      if(!cursor || cursor.decl.initializer!==value || !cursor.refs.length || cursor.refs.length>32)return
      const use=cursor.refs[0]
      const scope=n=>ts.findAncestor(n,x=>ts.isFunctionLike(x)||ts.isSourceFile(x))
      if(scope(use)!==scope(value) || use.pos<value.end)return
      // Iteration starts on the first next(). Subsequent calls on the
      // same iterator advance it without submitting the SQL again.
      if(cursor.refs.length>1) {
        const block=cursor.decl.parent.parent.parent
        if(!ts.isBlock(block))return
        for(const ref of cursor.refs) {
          const prop=outer(ref).parent,call=prop.parent
          if(!method(prop,'next') || !ts.isCallExpression(call) || call.arguments.length ||
            call.expression!==prop || !ts.isExpressionStatement(call.parent) || call.parent.parent!==block)return
        }
      }
      value=outer(use)
    }
    const p=value.parent
    if(method(p,'next') && ts.isCallExpression(p.parent) &&
        p.parent.expression===p && !p.parent.arguments.length)return p.parent
    if((ts.isForOfStatement(p) && p.expression===value) || ts.isSpreadElement(p))return value
  }
  // A runtime selector may choose among methods with the same submission
  // semantics. Enumerate literal values only, never infer from a type cast.
  function eagerChoices(expr) {
    const names=new Set(),pending=[expr],seen=new Set()
    for(let budget=0;pending.length;budget++) {
      if(budget>=32)return
      const next=pending.pop()
      if(!next)return
      const n=unwrap(next)
      const name=constant(n)
      if(name!==undefined) {
        if(!nativeTags.has(name) || name==='iterate')return
        names.add(name)
      }else if(ts.isConditionalExpression(n)){
        pending.push(n.whenTrue,n.whenFalse)
      }else if(ts.isIdentifier(n)){
        const decl=symbol(n)?.valueDeclaration
        if(!decl || seen.has(decl) || !isConst(decl) || !ts.isIdentifier(decl.name))return
        seen.add(decl)
        pending.push(decl.initializer)
      }else return
    }
    return [...names].sort().join(' | ')
  }
  function inspectTag(n,from) {
    const tag=unwrap(n.tag)
    const base=member(tag)?unwrap(tag.expression):null
    const name=base?methodName(tag):ts.isIdentifier(tag)?tag.text:undefined
    const handle=base && ts.isIdentifier(base) && handles.get(symbol(base))
    if(handle?.store) {
      accepted.add(base)
      const query=templateSQL(ts,n.template)
      const choices=name===undefined && ts.isElementAccessExpression(tag)?eagerChoices(tag.argumentExpression):undefined
      if((!nativeTags.has(name) && !choices) || !query ||
        (query.templateParameters && query.sql.split('?').length-1!==query.templateParameters))
        return problem(n,'Dynamic SQLite template requires review')
      let site=n
      if(name==='iterate'){
        if(ts.isExpressionStatement(outer(n).parent))return // discarded without stepping
        site=step(n)
        if(!site)return problem(n,'SQLite iterator may be consumed elsewhere')
      }
      queries.push({...at(site),from,...query,multi:false,database:handle.database,
        proof:{kind:'framework',detail:'node:sqlite SQLTagStore.'+(choices??name),origin:at(handle.store)}})
      return
    }
    let source=tag
    for(let i=0;i<16 && ts.isIdentifier(source);i++){
      const d=symbol(source)?.valueDeclaration
      if(!d || !isConst(d) || !d.initializer || !ts.isIdentifier(d.name))break
      source=unwrap(d.initializer)
    }
    const key=(member(source)?methodName(source):name)?.toLowerCase()
    const callback=ts.isIdentifier(source)&&symbol(source)?.declarations?.some(ts.isParameter)
    if(!opaqueTags.has(key)&&!callback)return
    const decl=checker.getResolvedSignature(n)?.declaration
    if(decl?.body || (decl && program.isSourceFileDefaultLibrary(decl.getSourceFile())))return
    const parts=templateSQL(ts,n.template)
    const q={...at(n),from,unbound:true}
    if(!parts || (parts.templateParameters && /^\s*\?/.test(parts.sql))) {
      if(!callback || opaqueTags.has(key))queries.push(q)
      return
    }
    queries.push({...q,hint:{name:opaqueTags.has(key)?key:'callback',form:'statement',value:parts.sql}})
  }
  function inspect(n,from) {
    if(ts.isTaggedTemplateExpression(n))return inspectTag(n,from)
    if(ts.isCallExpression(n) && n.arguments.length===1 && ts.isPropertyAccessExpression(n.expression)){
      const prop=n.expression, name=prop.name.text
      const value=literal(n.arguments[0])
      if((name==='prepare' || (name==='exec' && value && /^\s*(UPDATE|DELETE|REPLACE|INSERT|WITH|SELECT)\b/i.test(value)))
          && !handles.has(symbol(unwrap(prop.expression))) && !checker.getResolvedSignature(n)?.declaration?.body)
        queries.push({...at(n),from,unbound:true})
    }
    if(!active.length)return
    const receiver=sdkReceiver(n,sqliteDeclaration,'DatabaseSync')
    if(receiver && !handles.has(symbol(receiver)))queries.push({...at(n),from,unbound:true})
    if(!ts.isIdentifier(n)||accepted.has(n)||ts.isTypeReferenceNode(n.parent)||ts.isTypeQueryNode(n.parent))return
    const key=symbol(n)
    if(constructors.has(key)) {
      problem(n,'Dynamic or unsupported SQLite constructor')
      return
    }
    const handle=handles.get(key)
    if(!handle)return
    function invoke(value) {
      const ref=outer(value), prop=ref.parent, call=prop.parent
      if(ts.isPropertyAccessExpression(prop) && prop.expression===ref && ts.isCallExpression(call) && call.expression===prop)
        return {name:prop.name.text,call}
      return {}
    }
    const fail=()=>problem(n,'Dynamic SQL or escaped SQLite handle requires review')
    if(handle.store){
      const p=outer(n).parent
      if(ts.isPropertyAccessExpression(p) && ['size','capacity'].includes(p.name.text) &&
          !ts.isWriteAccess(outer(p)))return
      if(invoke(n).name==='clear')return
      return fail()
    }
    const {database}=handle
    let {sql}=handle
    let {name,call}=invoke(n)
    let multi=false
    if(sql===undefined) {
      if(name==='close') return
      if(!['prepare','exec'].includes(name)||call.arguments.length!==1)return fail()
      sql=literal(call.arguments[0])
      if(!sql)return fail()
      multi=name==='exec'
      if(!multi)({name,call}=invoke(call))
    }
    if(!multi&&!['get','all','run'].includes(name))return fail()
    queries.push({...at(call),from,database,sql,multi})
  }
  return {accepted,inspect,queries,database}
}
