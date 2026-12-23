import { framework, calls, literal, method, declarations, databaseName } from './lift.mjs'
import { checkPythonClient, indexPythonWrites } from './sqlite-python.mjs'

function client(id, language, module, constructor, terminals, inspect) {
  return framework(id,[language],(input,out) => {
    const check = inspect?.(input)
    for (const a of calls(input.anchors)) {
      if (a.module !== module || a.targetFile) continue
      const [first,...chain] = a.chain
      if (first.name !== constructor || check && !check(a,out)) continue
      const database = literal(first.args?.[0] ?? first.kwargs?.database)
      const verb = method(a)
      const prepared = chain.length===2 && chain[0].name==='prepare'
      const bound = module==='node:sqlite' ?
        first.construct && (verb==='exec' ? chain.length===1 : prepared) :
        chain.length===1 || chain.length===2 && chain[0].name==='cursor'
      if (terminals.includes(verb) && bound) {
        const sql = literal(chain[prepared ? 0 : chain.length-1].args?.[0])
        out.query(a,sql,database,['exec','executescript'].includes(verb))
      } else if (['close','prepare','cursor','commit','rollback',constructor].includes(verb)) out.consume(a)
      else if (!a.nested) out.uncertain(a,'unbound-client','Unsupported connection operation')
    }
  },{imports:[module]})
}
export const node = client('fw-node-sqlite','lang-ecmascript','node:sqlite','DatabaseSync',['exec','get','all','run','iterate'])
export const py = client('fw-py-sqlite','lang-python','sqlite3','connect',['execute','executemany','executescript'],checkPythonClient)
py.indexDeclarations = indexPythonWrites

const builders = {
  kysely:{ modules:['kysely','kysely-node-sqlite'], factory:['Kysely'], terminals:['execute','executeTakeFirst','executeTakeFirstOrThrow'] },
  drizzle:{ modules:['drizzle-orm'], factory:['drizzle'], terminals:['get','all','run','values','sync','execute'] },
  knex:{ modules:['knex'], factory:['knex','default'], terminals:['then','catch','finally','asCallback'] }
}
const read = ['selectFrom','from','select','table','()']
const write = ['update','updateTable','insertInto','deleteFrom','replaceInto','insert','delete','del','increment','decrement','truncate']
function tableName(arg, defs) {
  if (arg?.kind === 'literal') return arg.value
  if (arg?.module?.startsWith('drizzle-orm/') && arg.chain?.[0]?.name === 'sqliteTable')
    return literal(arg.chain[0].args?.[0])
  return defs.get(arg?.target)
}
const firstConstructor = (a,name)=>a.chain?.length===1 && a.chain[0].construct && a.chain[0].name===name
function connection(factory, name) {
  const arg = factory.args?.[0]
  if (name === 'knex') {
    if (!['sqlite3','better-sqlite3'].includes(literal(arg?.fields?.client))) return
    return literal(arg?.fields?.connection?.fields?.filename)
  }
  if (name === 'kysely') {
    const dialect = arg?.fields?.dialect
    if (!builders.kysely.modules.includes(dialect?.module) || dialect.targetFile ||
        !firstConstructor(dialect,'SqliteDialect') || !factory.construct) return
    const db = dialect.chain[0]?.args?.[0]?.fields?.database
    if (db?.module === 'node:sqlite' && !db.targetFile && firstConstructor(db,'DatabaseSync'))
      return literal(db.chain[0].args?.[0])
    return
  }
  if (arg?.module==='node:sqlite' && !arg.targetFile && firstConstructor(arg,'DatabaseSync'))
    return literal(arg.chain[0].args?.[0])
  return literal(arg)
}

function builder(name) {
  const { modules, factory, terminals } = builders[name]
  return framework('fw-' + name,['lang-ecmascript'],(input,out) => {
    const tables = new Map()
    for (const d of declarations(input)) {
      if (name !== 'drizzle' || d.value?.module !== 'drizzle-orm/sqlite-core' || d.value.chain?.[0]?.name !== 'sqliteTable') continue
      const table = literal(d.value.chain[0].args?.[0])
      tables.set(d.symbolId,table)
      out.resource(d,table)
    }
    for (const a of calls(input.anchors)) {
      if (!modules.some(m => a.module === m || a.module?.startsWith(m + '/')) || a.targetFile) continue
      const [first,...chain] = a.chain
      const verb = method(a)
      if (!factory.includes(first.name)) {
        if (['SqliteDialect','sqliteTable','integer','real','text','eq','and','or','not'].includes(first.name)) out.consume(a)
        continue
      }
      if (a.dynamic) continue
      out.consume(a)
      if (!chain.length || a.nested || ['destroy','close','toSQL','compile','prepare'].includes(verb)) continue
      if (!terminals.includes(verb) && !(a.awaited && name !== 'kysely')) continue
      if (name === 'drizzle' && verb === 'execute' && !a.awaited) {
        out.uncertain(a,'framework-lifecycle','Deferred result may not be consumed')
        continue
      }
      const db = connection(first,name)
      if (!databaseName(db)) {
        out.uncertain(a,'unbound-client','Query client has no fixed database')
        continue
      }
      const changes = chain.find(step => write.includes(step.name))
      const table = chain.find(step => read.includes(step.name) && step.args?.length &&
        step.name !== 'select') ?? changes
      if (name === 'drizzle' && !table) {
        out.query(a,literal(chain.at(-1).args?.[0]),db)
        continue
      }
      const arg = (name === 'drizzle' && changes ? changes : table)?.args?.[0]
      const relation = tableName(arg,tables)
      out.use(a,relation,changes ? 'write':'read',changes?.name ?? 'select',db)
    }
  },{imports:modules})
}
export const drizzle = builder('drizzle')
export const knex = builder('knex')
export const kysely = builder('kysely')

// An injected builder has no proven connection. A table literal together
// with a query chain still identifies the resource a mutation could affect.
function openMutation(a) {
  const reflect = a.root === 'Reflect' && !a.local && method(a) === 'apply'
  const receiver = reflect ? a.chain.at(-1).args?.[1] : a
  if (!receiver?.parameter || !receiver.chain.length) return
  const chain = receiver.chain
  const table = chain.find(step => ['from','table'].includes(step.name)) ?? chain[0]
  const name = literal(table.args?.[0])
  if (typeof name !== 'string' || !name) return
  const query = chain.some(step => ['where','andWhere','orWhere','from','table','whereIn','join'].includes(step.name))
  // A plain collection.delete(key) has no preceding table selection.
  const terminal = chain.at(-1)
  const direct = chain.length>1 && write.includes(terminal.name) &&
    (terminal.name!=='delete' || !terminal.args?.length)
  if (direct || query && (reflect || chain.some(step=>step.name===null || write.includes(step.name)))) return name
}

export const unbound = framework('fw-unbound-sql',['lang-ecmascript','lang-python','lang-go','lang-java','lang-rust','lang-clang'],
  ({language,anchors},out) => {
    for (const a of calls(anchors)) {
      if (language === 'lang-ecmascript' && !a.nested) {
        const resourceName = openMutation(a)
        if (resourceName) {
          out.uncertain(a,'unbound-client','Possible mutation through an unverified query builder',{resourceName})
          continue
        }
      }
      if ((!a.boundary && !a.dynamic) || a.module || a.nested || a.target || a.direct) continue
      const step = a.chain.find(s => ['execute','exec','query','run','selectFrom','insertInto','updateTable','deleteFrom',
        'prepare','prepareStatement','executeUpdate','executeQuery','Exec','Query','QueryRow'].includes(s.name))
      if (!step) continue
      const sql = literal(step.args?.[0])
      if (['selectFrom','insertInto','updateTable','deleteFrom'].includes(step.name))
        out.uncertain(a,'unbound-client','No statically verified query builder',typeof sql==='string'?{resourceName:sql}:{})
      else if (typeof sql==='string' && /^\s*(?:select|insert|update|delete|replace|with)\b/i.test(sql))
        out.unbound(a,sql)
      else if (!['run','exec','prepare'].includes(step.name) && step.args?.length)
        out.uncertain(a,'unbound-client','No statically verified database client')
    }
  })
