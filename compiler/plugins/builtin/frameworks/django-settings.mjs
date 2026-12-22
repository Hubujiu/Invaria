import { bySite, group, siteOf } from '../../../core/util.mjs'
import { literal } from './lift.mjs'

// String imports are resolved only against the selected Python snapshot.
// Competing roots, package/file collisions and missing modules stay open.
function moduleResolver(files,roots) {
  const paths = new Set(files.filter(f=>f.language==='lang-python').map(f=>f.file))
  const dirs = new Set()
  for (const file of paths) for (let i=file.indexOf('/');i>=0;i=file.indexOf('/',i+1)) dirs.add(file.slice(0,i))
  const bases = new Set(['.','src',...roots])
  return (name,candidates)=>{
    if (typeof name!=='string' || name.length>1024 || !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(name)) return
    // Exclude every possible settings file from source excerpts, even if the
    // module is ambiguous. Only a unique resolution can supply evidence.
    if (candidates) for (const base of bases) {
      const prefix = (base==='.' ? '' : base+'/')+name.replaceAll('.','/')
      for (const path of [prefix+'.py',prefix+'/__init__.py']) if (paths.has(path)) candidates.add(path)
    }
    let path = '', file
    for (const part of name.split('.')) {
      if (file && !dirs.has(file)) return
      path = path ? path+'/'+part : part
      const matches = new Set()
      for (const base of bases) {
        const prefix = base==='.' ? path : base+'/'+path
        if (paths.has(prefix+'.py')) matches.add(prefix+'.py')
        if (dirs.has(prefix)) matches.add(prefix)
      }
      if (matches.size!==1) return
      file = matches.values().next().value
    }
    if (dirs.has(file)) file+='/__init__.py'
    if (paths.has(file)) return file
  }
}

const empty = step=>step?.args?.length===0 && !Object.keys(step.kwargs).length

// Inspect the expression assigned to the proxy itself. An unrelated import
// in the same method is not proof of which implementation is instantiated.
function selector(setup,byOwner,selectors,{djangoPath,mutated}) {
  const rows = byOwner.get(setup) ?? []
  const assigned = rows.filter(a=>a.kind==='decl-anchor' && a.name.endsWith('._wrapped'))
  if (assigned.length!==1) return
  let expr = assigned[0].value
  if (!expr?.chain || expr.alias) return
  let constructor = expr.chain.at(-1)?.name==='()'
  let chain = constructor ? expr.chain.slice(0,-1) : expr.chain
  if (expr.target) {
    if (chain.length!==1 || !chain[0].rootCall || !empty(chain[0]) || mutated.has(expr.target)) return
    const candidates = byOwner.get(expr.target)?.filter(a=>a.returned)
    if (candidates?.length!==1) return
    selectors.push(expr.target)
    expr = candidates[0]
    chain = expr.chain
    if (chain.at(-1)?.name==='()') {
      if (constructor) return
      constructor = true
      chain = chain.slice(0,-1)
    }
  }
  const call = chain.at(-1)
  if (!constructor || !call || call.args?.length!==1 || Object.keys(call.kwargs).length || expr.alias) return
  const name = djangoPath(expr,call.rootCall ? [] : [...chain.slice(0,-1),{name:call.name}])
  if (name!=='utils.module_loading.import_string') return
  const [arg] = call.args
  if (arg.fallback && (!arg.fallbackParameter || selectors.length!==2)) return
  const value = arg.fallback ?? arg
  if (!value.alias) return djangoPath(value)?.match(/^conf\.settings\.([A-Z][A-Z0-9_]*)$/)?.[1]
}

const settingsModule = 'DJANGO_SETTINGS_MODULE'
function defaultPath(a) {
  if (a.kind!=='call-anchor' || a.module!=='os' || a.targetFile || !a.chain.length) return
  const path = [...(a.imported==='os'?[]:[a.imported]),...a.chain.filter(s=>!s.rootCall).map(s=>s.name)]
  const call = a.chain.at(-1)
  if (a.chain.slice(0,-1).some(s=>s.args)) return
  const name = path.join('.'), key = literal(call.args[0])
  if (['environ.clear','environ.popitem','environ.__ior__'].includes(name) || name==='environ.update' &&
      (call.args.length || settingsModule in call.kwargs || '**' in call.kwargs)) return null
  if (key!==undefined && key!==settingsModule) return
  if (['environ.pop','environ.__setitem__','environ.__delitem__','putenv','unsetenv'].includes(name)) return null
  if (name!=='environ.setdefault') return
  return key===settingsModule &&
    call.args.length===2 && !Object.keys(call.kwargs).length ? literal(call.args[1]) ?? null : null
}

function modified(mutated,name) {
  const [origin,path] = name.split('#')
  let prefix = origin+'#'
  for (const part of path.split('.')) {
    if (mutated.has(prefix+'*') || mutated.has(prefix+part)) return true
    prefix += part+'.'
  }
  return false
}

// Defaults describe source alternatives only. Never read process settings,
// evaluate configuration, or copy the text or value of an unknown key.
export function storageSettings(facts,roots,stores,info) {
  const {declarations,mutated,concrete} = info
  const resolve = moduleResolver(facts.files,roots)
  const anchors = facts.anchors.filter(a=>a.plugin==='lang-python')
  const byOwner = group(anchors,a=>a.from)
  const defaults = [], configs = new Set(), candidates = new Set()
  let invalid = false
  for (const a of anchors) {
    if (a.kind==='call-anchor' && a.module==='django' && a.chain.length) {
      const call = a.chain.at(-1)
      const name = info.djangoPath(a,call.rootCall ? [] : [...a.chain.slice(0,-1),{name:call.name}])
      // configure() can supply an entirely different settings object.
      if (name==='conf.settings.configure') invalid = true
    }
    const module = defaultPath(a)
    if (module===undefined) continue
    const file = resolve(module,candidates)
    if (!file || a.from!==a.file+'#<module>' || a.alias) { invalid = true; continue }
    if (a.column!==1) invalid = true
    defaults.push({...siteOf(a),module})
    configs.add(file)
  }
  defaults.sort(bySite)
  const settingsFiles = [...candidates].sort()
  if (configs.size!==1 || new Set(defaults.map(d=>d.module)).size!==1 ||
      modified(mutated,'import:os#environ.setdefault') || modified(mutated,'import:os#environ.'+settingsModule) ||
      modified(mutated,'import:django#utils.module_loading.import_string')) invalid = true
  // A string import sees class replacements and method patches too. The
  // public class and its implementation-module alias share the same type.
  const replaced = new Set()
  for (const path of concrete) {
    const id = 'import:django#'+path
    if (modified(mutated,id) || [...mutated].some(key=>key.startsWith(id+'.'))) replaced.add(path.split('.').at(-1))
  }
  for (const store of stores) {
    const setup = store.storageClass+'._setup', selectors = [setup]
    const key = selector(setup,byOwner,selectors,info)
    const config = store.storageConfig = {key:key ?? null,selectors,settingsFiles,defaults:key ? defaults : [],assignments:[],
      incomplete:!key || invalid || modified(mutated,'import:django#conf.settings.'+key) ||
        modified(mutated,'import:django#conf.settings._wrapped.'+key)}
    if (!key) continue
    for (const file of configs) {
      const rows = byOwner.get(file+'#<module>') ?? []
      const values = rows.filter(a=>a.kind==='decl-anchor' && a.name===key)
      if (values.filter(a=>a.column===1).length!==1 || modified(mutated,file+'#'+key) ||
          values.some(a=>a.outerWrite || (a.bindingCount ?? 1)!==values.length) ||
          rows.some(a=>a.kind==='import-anchor' && (a.local===key || a.local==='*'))) config.incomplete = true
      for (const a of values) {
        const path = literal(a.value)
        if (typeof path!=='string' || !path.includes('.')) { config.incomplete = true; continue }
        const item = {...siteOf(a),path}
        if (path.startsWith('django.') && concrete.has(path.slice(7))) {
          if (replaced.has(path.split('.').at(-1))) { config.incomplete = true; continue }
        } else {
          const dot = path.lastIndexOf('.'), owner = resolve(path.slice(0,dot))
          const symbol = owner+'#'+path.slice(dot+1)
          const cls = declarations.get(symbol)
          if (!owner || !cls?.bases || cls.dynamicClass || cls.from!==owner+'#<module>' ||
              mutated.has(symbol) || mutated.has(owner+'#*')) { config.incomplete = true; continue }
          item.symbol = symbol
        }
        config.assignments.push(item)
      }
    }
    config.assignments.sort(bySite)
  }
}
