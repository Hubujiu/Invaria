#!/usr/bin/env node
import path from 'node:path'
import { bus } from './commands/index.mjs'
import { ensure, failure, isObject, json, strictJSON } from './core/util.mjs'
import { session } from './watch.mjs'

const kebab = name => name.replace(/[A-Z]/g,c=>'-'+c.toLowerCase())
const camel = name => name.replace(/-([a-z])/g,(_,c)=>c.toUpperCase())
const convert = (value,schema) => {
  if (schema.type==='boolean') return value==='true'?true:value==='false'?false:value
  if (schema.type==='integer' || schema.type==='number') return /^-?\d+$/.test(value) ? Number(value) : value
  if (schema.type==='array' && !value.trimStart().startsWith('[')) return value.split(',')
  if (schema.type==='object' || schema.type==='array') return strictJSON(value,'argument')
  if (!schema.type) {
    if (/^(?:true|false|null|-?\d+)$|^[\[{"]/.test(value.trimStart())) return strictJSON(value,'argument')
  }
  return value
}
export function parse(argv) {
  const rest = []
  let root = process.cwd(),help = false,describe = false
  for (let i=0; i<argv.length; i++) {
    const arg = argv[i]
    if (arg==='--root' || arg.startsWith('--root=')) {
      const value = arg==='--root' ? argv[++i] : arg.slice(7)
      ensure(value,'INVALID_INPUT','Expected --root directory')
      root = path.resolve(value)
    } else if (arg==='--help' || arg==='-h') help = true
    else if (arg==='--describe') describe = true
    else if (arg!=='--json') rest.push(arg)
  }
  if (!rest.length || rest[0]==='help') return {root,help:true,describe}
  let name = rest.shift()
  while (!bus.lookup(name) && rest.length && !rest[0].startsWith('--')) name += ' '+rest.shift()
  const spec = bus.lookup(name)
  if (!spec && help) return {root,group:name,help}
  ensure(spec,'UNKNOWN_COMMAND','Unknown command '+name)
  if (help || describe) return {root,help,describe,spec}
  const args = Object.create(null)
  const properties = spec.inputSchema.properties ?? {}
  let index = 0
  const set = (name,value) => {
    ensure(name && Object.hasOwn(properties,name),'INVALID_INPUT','Unknown or extra argument '+(name??value))
    ensure(!Object.hasOwn(args,name),'INVALID_INPUT','Duplicate argument '+name)
    args[name] = value
  }
  while (rest.length) {
    const raw = rest.shift()
    if (!raw.startsWith('--')) {
      const key = spec.positionals[index++]
      set(key,convert(raw,properties[key] ?? {type:'string'}))
      continue
    }
    const eq = raw.indexOf('=')
    const flag = eq<0 ? raw.slice(2) : raw.slice(2,eq)
    if (flag==='locations') { set('includeSource',false); continue }
    if (flag==='format' && (eq<0?rest[0]:raw.slice(eq+1))==='json' && !properties.format) {
      if (eq<0) rest.shift()
      continue
    }
    if (flag==='input') {
      const input = strictJSON(eq<0 ? rest.shift() : raw.slice(eq+1),'--input')
      ensure(isObject(input),'INVALID_INPUT','Expected an argument object')
      for (const [key,value] of Object.entries(input)) set(key,value)
      continue
    }
    const key = camel(flag.replace(/^no-/,''))
    const schema = properties[key]
    ensure(schema,'INVALID_INPUT','Unknown option --'+flag)
    const bool = schema.type==='boolean'
    ensure(!flag.startsWith('no-') || bool,'INVALID_INPUT','Expected boolean option')
    const value = eq>=0 ? raw.slice(eq+1) : bool && !['true','false'].includes(rest[0]) ?
      String(!flag.startsWith('no-')) : rest.shift()
    ensure(value!==undefined,'INVALID_INPUT','Missing --'+flag+' value')
    set(key,convert(value,schema))
  }
  return {root,name:spec.name,args}
}

function usage(group,spec) {
  const commands = bus.describe().filter(c=>(!spec || c.name===spec.name) && (!group || c.name.startsWith(group+' ')))
  const lines = ['Invaria  ·  Schema v3','invaria <command> [--root DIR] [--input JSON] [--help | --describe]','']
  for (const c of commands) {
    const fields = c.inputSchema.properties
    const options = Object.keys(fields).map(key=>{
      const required = c.inputSchema.required?.includes(key)
      const value = c.positionals.includes(key) ? key.toUpperCase() : '--'+kebab(key)+(fields[key].type==='boolean' ? '' : ' VALUE')
      return required ? value : '['+value+']'
    })
    lines.push('  '+c.name+(spec ? ' '+options.join(' ') : '')+'   '+c.description)
  }
  return lines.join('\n')+'\n'
}

export async function main(argv = process.argv.slice(2)) {
  const {name,args,root,help,describe,spec,group} = parse(argv)
  if (describe) return process.stdout.write(json(spec ? bus.describe().find(s=>s.name===spec.name):bus.describe()))
  if (help) return process.stdout.write(usage(group,spec))
  const send = result => process.stdout.write(JSON.stringify(result)+'\n')
  const client = session(root,'human',send)
  const result = await client.invoke(name,args)
  if (name!=='watch' || result.error) client.close()
  if (result.error) {
    process.stderr.write(json(result))
    process.exitCode = 2
  } else if (name==='watch') {
    send(result)
    const stop = () => client.close()
    process.once('SIGINT',stop)
    process.once('SIGTERM',stop)
  } else {
    process.stdout.write(json(result))
    if (['check','pr'].includes(name) && result.verdict==='blocked') process.exitCode=1
    else if ((name==='bindings generate' && result.counts.failed) ||
      result.reanalysis?.error || result.reanalysis?.counts.failed) process.exitCode=2
  }
}
if (import.meta.main) main().catch(error=>{
  process.stderr.write(json(failure(error)))
  process.exitCode = 2
})
