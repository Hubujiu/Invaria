import {calls, declarations} from './lift.mjs'

// A connection can use a caller-supplied factory. A known database string
// alone cannot establish what that object's execute() does.
const positional = ['database','timeout','detect_types','isolation_level','check_same_thread','factory','cached_statements','uri']
const arities = new Map([['execute',[1,2]],['executemany',[2]],['executescript',[1]]])
const factory = call=>call.args?.[call.name==='connect' ? 5 : 0] ?? call.kwargs?.factory

function accepts(call, parameters, keywords=[]) {
  if (!call?.args || call.repeatedKeywords || call.args.length>parameters.length || call.args.some(a=>a.spread))
    return false
  return Object.keys(call.kwargs ?? {}).every(key=>
    parameters.indexOf(key)>=call.args.length || keywords.includes(key))
}

function standardFactory(arg,name) {
  if (arg===undefined) return true
  if (arg.module!=='sqlite3' || arg.targetFile || arg.dynamic) return false
  return arg.imported===name && !arg.chain.length ||
    arg.imported==='sqlite3' && arg.chain.length===1 && arg.chain[0].name===name && !arg.chain[0].args
}

function standardCall(a) {
  const [connect,second] = a.chain
  if (a.imported!==(connect.rootCall ? 'connect' : 'sqlite3') ||
    !accepts(connect,positional,['autocommit']) || !connect.args.length && !connect.kwargs?.database ||
    !standardFactory(factory(connect),'Connection')) return false
  if (second?.name==='cursor' && (!accepts(second,['factory']) ||
      !standardFactory(factory(second),'Cursor'))) return false
  const terminal = a.chain.at(-1), counts = arities.get(terminal.name)
  if (!counts) return true
  // execute, executemany and executescript take positional-only arguments.
  return (a.chain.length===2 || a.chain.length===3 && second.name==='cursor') &&
    counts.includes(terminal.args?.length) && !terminal.args.some(arg=>arg.spread) &&
    !Object.keys(terminal.kwargs ?? {}).length
}

function index(anchors) {
  const writes = new Map()
  for (const d of anchors) for (const key of d.mutates ?? []) {
    if (!writes.has(key)) writes.set(key,new Set())
    writes.get(key).add(d)
  }
  return writes
}

// A third module can change a standard import or a module-level alias.
// A cursor method belongs to the cursor, not to the connection.
function* replacements(writes,a) {
  const keys = [a.file+'#*',a.file+'#'+a.root,a.aliasTarget,'import:sqlite3#*','import:sqlite3#connect']
  for (const step of a.chain.slice(0,2)) if (step.name==='connect' || step.name==='cursor') {
    const arg = factory(step)
    if (arg?.root) keys.push(a.file+'#'+arg.root,arg.aliasTarget)
  }
  const methods = [['Connection',a.chain[1]?.name]]
  if (a.chain[1]?.name==='cursor') methods.push(['Cursor',a.chain[2]?.name])
  for (const [owner,verb] of methods) {
    const prefix = 'import:sqlite3#'+owner
    keys.push(prefix,prefix+'.*',prefix+'.__getattribute__',prefix+'.__init__',prefix+'.__new__')
    if (verb) keys.push(prefix+'.'+verb)
  }
  for (const key of keys) yield* writes.get(key) ?? []
}

export function checkPythonClient(input) {
  const writes = index(declarations(input))
  return (a,out)=>{
    const changed = new Set(Array.from(replacements(writes,a),d=>d.file))
    if (!changed.size && standardCall(a)) return true
    const u = out.uncertain(a,'unbound-client','SQLite receiver or call signature is not verified')
    if (changed.size) u.providerWrites = [...changed].sort()
    return false
  }
}

export function indexPythonWrites(facts) {
  const writes = index(facts.anchors.filter(a=>a.plugin==='lang-python'))
  return ({file,anchors,imported})=>{
    const present = new Set([file,...imported.map(a=>a.file)])
    const extra = new Set()
    for (const a of calls(anchors)) {
      if (a.module!=='sqlite3' || a.targetFile || a.chain?.[0]?.name!=='connect') continue
      for (const d of replacements(writes,a)) if (!present.has(d.file)) extra.add(d)
    }
    return [...extra]
  }
}
