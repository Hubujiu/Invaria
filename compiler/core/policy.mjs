import fs from 'node:fs'
import path from 'node:path'
import { config, safePart } from './snapshot.mjs'
import { ensure, isObject, strictJSON, unique } from './util.mjs'
import { scopes } from './schema.mjs'

export const policySite = { file:config,line:1,column:1 }
const id = /^[\p{L}_][\p{L}\p{M}\p{N}_-]*$/u
export const defaults = Object.freeze({
  CRITICAL_PROTECTED:'block', CROSS_BOUNDARY:'review', INTERNAL_CONTAINED:'warn', INACTIVE_OR_UNMODELED:'warn'
})
function check(ok, message) { ensure(ok,'INVALID_POLICY',message) }
const keys = (value, known) => isObject(value) && Object.keys(value).every(k => known.includes(k))
const text = s => typeof s === 'string' && s.trim().length && s.length <= 8192
const distinct = a => Array.isArray(a) && new Set(a).size === a.length
export const matches = (file, root) => root.endsWith('/*') ? path.posix.dirname(file) === root.slice(0,-2) :
  file === root || file.startsWith(root + '/')

export function validatePolicy(input) {
  check(keys(input,['modules','entities','dependencies','layers','acyclic','contracts','uncertainty','forbidImports']),
    'Expected modules, entities and static architecture rules')
  const policy = {modules:{},entities:{},...input}
  const { modules, entities, dependencies, layers, acyclic, contracts, uncertainty, forbidImports } = policy
  check(isObject(modules) && isObject(entities),'Invalid modules or entities')
  const rootList = []
  for (const [name, dirs] of Object.entries(modules)) {
    const roots = [dirs].flat()
    check(id.test(name) && roots.length,'Invalid module ' + name)
    for (const root of roots) {
      check(text(root) && root.replace(/\/\*$/,'').split('/').every(safePart),'Invalid module path ' + root)
      check(!rootList.some(r => r === root || !r.endsWith('/*') && matches(root,r) ||
        !root.endsWith('/*') && matches(r,root)), 'Overlapping module root ' + root)
      rootList.push(root)
    }
  }
  const known = ref => typeof ref === 'string' && Object.hasOwn(modules,ref)
  const bindings = new Set()
  for (const [name, e] of Object.entries(entities)) {
    check(id.test(name) && keys(e,['owner','binding','public','bindingMode']) && known(e.owner) && text(e.binding) &&
      (e.bindingMode===undefined || e.bindingMode==='location' || e.bindingMode==='export') &&
      /^[^#]+#[^#]+$/.test(e.binding) && !bindings.has(e.binding) && distinct(e.public) && e.public.length &&
      e.public.every(text),'Invalid entity ' + name)
    bindings.add(e.binding)
  }
  const moduleList = xs => distinct(xs) && xs.every(known)
  if (dependencies !== undefined) {
    check(isObject(dependencies),'Expected named dependency rules')
    for (const [name,rule] of Object.entries(dependencies))
      check(id.test(name) && keys(rule,['from','only','deny']) && moduleList(rule.from) && rule.from.length &&
        (('only' in rule) !== ('deny' in rule)) && moduleList(rule.only ?? rule.deny),'Invalid dependency rule ' + name)
  }
  if (layers !== undefined) check(Array.isArray(layers) && layers.every(a => moduleList(a) && a.length) &&
    moduleList(layers.flat()) && layers.flat().length === Object.keys(modules).length,
    'Layers must list every module once, top to bottom')
  if (acyclic !== undefined) check(typeof acyclic === 'boolean','Invalid acyclic rule')
  if (contracts !== undefined) {
    check(isObject(contracts),'Expected named signature contracts')
    for (const [name,c] of Object.entries(contracts)) check(id.test(name) && keys(c,['entity','entry','signature']) &&
      Object.hasOwn(entities,c.entity) && entities[c.entity].public.includes(c.entry) && text(c.signature),
      'Expected an entity, public entry and static signature in ' + name)
  }
  if (uncertainty !== undefined) check(keys(uncertainty,scopes) && Object.values(uncertainty).every(action =>
    ['block','review','warn'].includes(action)), 'Invalid uncertainty scope or action')
  if (forbidImports !== undefined) {
    check(isObject(forbidImports),'Expected named import rules')
    for (const [name,r] of Object.entries(forbidImports)) check(id.test(name) && keys(r,['from','to','except']) &&
      text(r.from) && text(r.to) && (!r.except || distinct(r.except) && r.except.every(text)),'Invalid import rule ' + name)
  }
  return policy
}

export function readPolicy(root,file = config) {
  const source = path.resolve(root,file)
  const st = fs.lstatSync(source)
  check(st.isFile() && st.size <= 1024 * 1024,'Expected a policy file up to 1 MiB')
  return validatePolicy(strictJSON(fs.readFileSync(source,'utf8'),file))
}

export function inferredModules(files,roots) {
  const modules = Object.create(null)
  const paths = unique(files.map(file => {
    const base = roots.find(r => file.startsWith(r + '/'))
    if (roots.length > 1) return base
    const rest = file.slice(base.length + 1)
    return base + '/' + (rest.includes('/') ? rest.split('/')[0] : '*')
  }))
  for (const root of paths) {
    const name = root.split('/').at(-1)
    let key = name === '*' ? 'root' : name
    while (Object.hasOwn(modules,key)) key += '_'
    modules[key] = root
  }
  return modules
}
