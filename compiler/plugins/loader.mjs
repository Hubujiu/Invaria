import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { provider } from './symbols/index.mjs'
import { patternPack } from './patterns.mjs'
import { request } from './worker.mjs'
import { spawnSync } from 'node:child_process'
import { digest, ensure, hash, InvariaError, isObject, strictJSON } from '../core/util.mjs'
import { normalize, sourceIndex } from '../core/facts.mjs'
import { SymbolHints,validate, validateManifest } from '../core/schema.mjs'

const methods = { 'symbol-provider':'symbols', language:'parse', framework:'lift', linker:'link' }
// Invalidate a previous installation's cache after updating the built-in
// analyzers, even if their manifest versions have not yet been bumped.
const builtinDir = new URL('./builtin/', import.meta.url)
const builtinRevision = digest(fs.readdirSync(builtinDir,{recursive:true})
  .filter(file=>/\.(mjs|py|lock)$/.test(file)).sort().map(file=>[file,hash(fs.readFileSync(new URL(file,builtinDir)))]))
function stdio(source, manifest, revision) {
  const dir = path.dirname(source)
  const entry = path.resolve(dir,manifest.entry)
  const argv = [...(manifest.args ?? []),entry]
  if (manifest.transport==='jsonrpc') {
    const {runtime,timeoutMs,maxRssMb,maxRequests} = manifest
    const spec = { key:source, revision, runtime, argv, cwd:dir, timeoutMs, maxRssMb, maxRequests }
    return (method,params)=>request(spec,method,params)
  }
  return (method, params) => {
    const result = spawnSync(manifest.runtime, argv, {
      cwd:dir, encoding:'utf8', timeout:manifest.timeoutMs ?? 60000, killSignal:'SIGKILL', maxBuffer:128 * 1024 * 1024,
      input:JSON.stringify({ protocol:3, method, params }) + '\n'
    })
    ensure(result.status === 0, 'PLUGIN_FAILED', manifest.id + ' ' + method + ' — ' +
      (result.error?.message || result.stderr?.trim().slice(-500) || result.signal || result.status))
    const response = strictJSON(result.stdout,manifest.id)
    ensure(isObject(response) && !response.error,'PLUGIN_CONTRACT',manifest.id + ' — ' +
      (response?.error?.message ?? 'Expected a JSON object'))
    return response.result ?? response
  }
}

// A plugin executes with the user's privileges. Only explicit installation
// resolves paths or package names. Repository manifests never load executable code.
export function resolveSource(root, name) {
  const source = path.resolve(root,name)
  if (fs.existsSync(source) && fs.statSync(source).isFile()) return fs.realpathSync(source)
  const resolve = createRequire(path.join(root,'package.json')).resolve
  const target = resolve(name.startsWith('.') ? source : name)
  ensure(path.isAbsolute(target), 'PLUGIN_CONTRACT','Expected a plugin package or local file')
  return fs.realpathSync(target)
}

export async function load(source, builtin) {
  let manifest, call, fingerprint, hooks, sourceInput, relative = !!builtin
  if (!builtin && path.extname(source) === '.json') {
    manifest = validateManifest(strictJSON(fs.readFileSync(source,'utf8'),source))
    if (manifest.provider) {
      ({call,fingerprint} = provider(source,manifest))
    } else if (manifest.rules) {
      ({call,fingerprint,sourceInput} = patternPack(source,manifest,builtinRevision))
      relative = !sourceInput
    } else {
      ensure(manifest.entry && manifest.runtime,'PLUGIN_CONTRACT','Expected runtime and entry in the stdio manifest')
      fingerprint = digest([manifest,hash(fs.readFileSync(path.resolve(path.dirname(source),manifest.entry)))])
      call = stdio(source,manifest,fingerprint)
    }
  } else {
    fingerprint = builtin ? digest([builtinRevision,builtin.manifest,process.version,process.env.INVARIA_PYTHON]) : hash(fs.readFileSync(source))
    const module = builtin ?? await import(pathToFileURL(source).href + '?v=' + fingerprint)
    hooks = module.default ?? module
    manifest = validateManifest(hooks.manifest)
    const method = methods[manifest.kind]
    ensure(typeof hooks[method] === 'function','PLUGIN_CONTRACT',manifest.id + ' missing ' + method)
    call = (name,params) => hooks[name]?.(params)
  }
  return { manifest, source, fingerprint, sourceInput, relative, builtin:!!builtin, stubs:!!(hooks?.provideVirtualStubs || manifest.virtualStubs),
    async invoke(method, params = {}) {
      try {
        const data = await call(method, params)
        if (hooks && method === 'probe' && !hooks.probe) return { ok:true,checked:'manifest' }
        ensure(isObject(data), 'PLUGIN_CONTRACT',manifest.id + ' — expected object from ' + method)
        return data
      } catch (error) {
        throw new InvariaError(error.code === 'PLUGIN_FAILED' ? error.code : 'PLUGIN_CONTRACT',
          manifest.id + '.' + method + ' — ' + error.message)
      }
    }
  }
}

export function configured(plugin, settings = {}) {
  const { config = {}, enabled = true } = settings
  if (plugin.manifest.configSchema)
    validate(plugin.manifest.configSchema,config,plugin.manifest.id + ' config','PLUGIN_CONTRACT')
  return { ...plugin, id:plugin.manifest.id, enabled, config,
    stamp:digest([plugin.manifest,plugin.fingerprint,JSON.stringify(config)]) }
}

export async function probe(plugin) {
  const result = await plugin.invoke('probe',{ options:plugin.config })
  ensure(result.ok === true,'PLUGIN_FAILED',plugin.id + ' — ' + (result.message ?? 'probe failed'))
  const { sample,kind } = plugin.manifest
  if (!sample) return result
  const options = plugin.config
  if (kind!=='language') {
    const raw = await plugin.invoke(methods[kind],{ ...structuredClone(sample.params),options })
    if (kind==='symbol-provider') validate(SymbolHints,raw,plugin.id,'PLUGIN_CONTRACT')
    else normalize(plugin,raw,sourceIndex(sample.files ?? {}),new Map(),'default')
    return {ok:true,checked:methods[kind]}
  }
  const paths = Object.keys(sample)
  ensure(paths.length && Object.values(sample).every(s=>typeof s==='string'),'PLUGIN_CONTRACT','Expected file map sample')
  const output = await plugin.invoke('parse',{files:{...sample},paths,roots:['src'],options,virtualStubs:{}})
  const index = sourceIndex(sample)
  let symbols = 0, engine
  for (const path of paths) {
    const ir = output.byFile?.[path] ?? output
    const declarations = new Map((ir.symbols ?? []).map(s=>[s.id,s]))
    normalize(plugin,ir,index,declarations,'default')
    ensure(!ir.parseErrors?.length,'PLUGIN_FAILED',plugin.id+' — '+ir.parseErrors?.[0]?.message)
    symbols+=declarations.size
    engine=ir.engine
  }
  return {ok:true,checked:'parse',engine,symbols}
}
