import { calls, framework, literal, method } from './lift.mjs'

const foreign = {kind:'call',effectBound:'may-call'}
const system = new Map(Object.entries({int:'i32',uint:'u32',short:'i16',ushort:'u16',long:'i64',ulong:'u64',
  float:'f32',double:'f64',void:'void',byte:'u8',sbyte:'i8'}))
function prototype(ret,params) {
  if (ret && params.every(v => v && v !== 'void')) return ret + '(' + params.join(',') + ')'
}
export const pinvoke = framework('fw-csharp-pinvoke',['lang-csharp'],({anchors},out) => {
  for (const a of anchors) {
    if (a.kind !== 'foreign-anchor') continue
    const d = a.declaration
    const attr = d.annotations.filter(s => /\bDllImport(?:Attribute)?\s*\(/.test(s))
    if (!attr.length) continue
    const match = /^\[\s*(System\.Runtime\.InteropServices\.)?DllImport(?:Attribute)?\(\s*"([\w.-]+)"\s*,\s*EntryPoint\s*=\s*"(\w+)"\s*,\s*ExactSpelling\s*=\s*true\s*,\s*CallingConvention\s*=\s*CallingConvention\.Cdecl\s*\)\s*\]$/.exec(attr[0])
    const signature = prototype(system.get(d.returnType),d.parameters.map(t => system.get(t)))
    if (attr.length === 1 && match && signature && d.parameters.length === a.arguments.length &&
        (match[1] || d.imports.includes('using System.Runtime.InteropServices;')) &&
        ['static','extern'].every(m => d.modifiers.includes(m))) out.foreign(a,match[3],signature,'call',match[2])
    else out.uncertain(a,'ambiguous-link','P/Invoke declaration is not an exact C ABI binding',foreign)
  }
})

function cPrototypes(preamble) {
  const entries = new Map()
  // Only an entire list of plain extern declarations is accepted. In
  // particular an inactive preprocessor branch cannot supply a prototype.
  const body = preamble.replace(/^\/\*([\s\S]*?)\*\/$/,'$1').replace(/^\/\/\s*/gm,'').trim()
  if (!body.endsWith(';')) return entries
  for (const item of body.slice(0,-1).split(';')) {
    const match = /^extern\s+(\w+)\s+(\w+)\s*(?:\(([^()]*)\)|\[\s*(\d+)\s*\])$/.exec(item.trim())
    if (!match) return new Map()
    const [,type,name,args,length] = match
    const base = system.get(type)
    const params = args && args.trim() !== 'void' ? args.split(',').map(arg => system.get(/^(\w+)(?:\s+\w+)?$/.exec(arg.trim())?.[1])) : []
    const signature = length && base ? '[' + base + ';' + length + ']' : prototype(base,params)
    entries.set(name,entries.has(name) ? null : {signature,array:!!length,arity:params.length})
  }
  return entries
}

export const cgo = framework('fw-go-cgo',['lang-go'],({anchors},out) => {
  const decl = anchors.find(a => a.kind === 'import-anchor' && a.module === 'C')
  if (!decl) return
  const entries = cPrototypes(decl.preamble)
  for (const a of anchors) {
    if (a.module !== 'C' || !a.chain) continue
    const name = method(a), proto = entries.get(name)
    if (system.has(name) && a.chain.length === 1) { out.consume(a); continue }
    if (proto?.signature && a.chain.length === 1 && (proto.array ? a.kind === 'access-anchor' :
        a.kind === 'call-anchor' && a.chain[0].args?.length === proto.arity))
      out.foreign(a,name,proto.signature,a.effect ?? 'call')
    else out.uncertain(a,'ambiguous-link','Missing or unsupported cgo declaration',foreign)
  }
},{imports:['C']})

export const jdbc = framework('fw-jdbc',['lang-java'],({anchors},out) => {
  for (const a of calls(anchors)) {
    if (a.module !== 'java.sql.DriverManager') continue
    const [connect,prepare] = a.chain
    const url = literal(connect.args?.[0]), verb = method(a)
    const db = connect.name === 'getConnection' && typeof url === 'string' && url.startsWith('jdbc:sqlite:') ? url.slice(12) : null
    if (['execute','executeQuery','executeUpdate','executeLargeUpdate'].includes(verb)) {
      const args = a.chain.at(-1).args
      const source = prepare.name === 'prepareStatement' && !args.length ? prepare :
        prepare.name === 'createStatement' ? a.chain.at(-1) : null
      out.query(a,literal(source?.args?.[0]),db)
    } else if (['getConnection','prepareStatement','createStatement','close','next','commit','rollback'].includes(verb) ||
        /^(?:set|get)(?:Int|Long|String|Double|Object|Boolean|Date|Bytes)$/.test(verb)) out.consume(a)
    else out.uncertain(a,'unbound-client','Unsupported JDBC operation')
  }
},{imports:['java.sql']})

export const goSql = framework('fw-go-sql',['lang-go'],({anchors},out) => {
  for (const a of calls(anchors)) {
    if (a.module !== 'database/sql') continue
    const first = a.chain[0], verb = method(a)
    const db = first.name === 'Open' && ['sqlite3','sqlite'].includes(literal(first.args?.[0])) ? literal(first.args?.[1]) : null
    if (/^(Exec|Query|QueryRow)(Context)?$/.test(verb)) {
      const statement = a.chain.find(c => /^Prepare(Context)?$/.test(c.name)) ?? a.chain.at(-1)
      out.query(a,literal(statement.args?.[statement.name.endsWith('Context') ? 1 : 0]),db)
    } else if (['Open','Prepare','PrepareContext','Close','Scan','Next','Err','Ping','Begin','Commit','Rollback'].includes(verb)) out.consume(a)
    else out.uncertain(a,'unbound-client','Unsupported database handle')
  }
},{imports:['database/sql']})

export const rusqlite = framework('fw-rusqlite',['lang-rust'],({anchors},out) => {
  for (const a of calls(anchors)) {
    if (a.module !== 'rusqlite' || a.chain[0]?.name !== 'Connection') continue
    const verb = method(a)
    const db = a.chain[1]?.name === 'open' ? literal(a.chain[1].args?.[0]) : null
    if (['query','query_map','query_row','execute','execute_batch'].includes(verb)) {
      const statement = a.chain.find(c => c.name === 'prepare') ?? a.chain.at(-1)
      out.query(a,literal(statement.args?.[0]),db,verb === 'execute_batch')
    } else if (['open','unwrap','prepare','expect','close','transaction','commit'].includes(verb)) out.consume(a)
    else out.uncertain(a,'unbound-client','Unsupported connection method')
  }
},{imports:['rusqlite']})

export const cSqlite = framework('fw-c-sqlite',['lang-clang'],({anchors},out) => {
  const opened = new Map(), prepared = new Map()
  const bind = (map,ref,value) => {
    const key = ref?.operand?.id
    if (key) map.set(key,map.has(key) ? null : value)
  }
  for (const a of calls(anchors)) {
    if (a.module !== 'sqlite3.h') continue
    const { name, args } = a.chain[0]
    if (name === 'sqlite3_open' || name === 'sqlite3_open_v2') {
      bind(opened,args[1],literal(args[0]))
      out.consume(a)
    } else if (name === 'sqlite3_prepare_v2') {
      bind(prepared,args[3],{db:opened.get(args[0]?.id),sql:literal(args[1])})
      out.consume(a)
    } else if (name === 'sqlite3_step') {
      const statement = prepared.get(args[0]?.id)
      out.query(a,statement?.sql,statement?.db)
    } else if (name === 'sqlite3_exec') out.query(a,literal(args[1]),opened.get(args[0]?.id),true)
    else out.consume(a)
  }
},{imports:['sqlite3.h'],virtualStubs:true})
cSqlite.provideVirtualStubs = () => ({ 'sqlite3.h':[
  '#pragma once','#define SQLITE_OK 0','#define SQLITE_DONE 101','#define SQLITE_ROW 100',
  '#ifndef NULL','#define NULL 0','#endif',
  'typedef struct sqlite3 sqlite3;', 'typedef struct sqlite3_stmt sqlite3_stmt;',
  'int sqlite3_open(const char*, sqlite3**);', 'int sqlite3_open_v2(const char*, sqlite3**, int, const char*);',
  'int sqlite3_prepare_v2(sqlite3*, const char*, int, sqlite3_stmt**, const char**);',
  'int sqlite3_exec(sqlite3*, const char*, int (*)(void*,int,char**,char**), void*, char**);',
  'int sqlite3_step(sqlite3_stmt*);', 'int sqlite3_finalize(sqlite3_stmt*);','int sqlite3_close(sqlite3*);',
  'int sqlite3_bind_int(sqlite3_stmt*,int,int);','int sqlite3_column_int(sqlite3_stmt*,int);'
].join('\n') })
