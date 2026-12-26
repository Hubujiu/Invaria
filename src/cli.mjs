#!/usr/bin/env node
import path from 'node:path'
import { once } from 'node:events'
import { parseArgs } from 'node:util'
import pkg from '../package.json' with {type: 'json'}
import { lookup } from './tools.mjs'
import { catalog as tools, execute } from './commands.mjs'
import { ensure, failure, isObject, strictJSON } from './util.mjs'

// Older Node 24 releases print a non-JSON notice on the same channel as
// structured failures. Filter only that notice in the executable, not the library.
for (const listener of process.rawListeners('warning')) {
  process.off('warning',listener)
  process.on('warning',warning=>{
    if (warning.name === 'ExperimentalWarning' && warning.message ===
        'SQLite is an experimental feature and might change at any time') return
    listener.call(process,warning)
  })
}

const options = {
  help: {type: 'boolean', short: 'h'}, version: {type: 'boolean', short: 'v'},
  describe: {type: 'boolean'}, pretty: {type: 'boolean'}, json: {type: 'boolean'},
  root: {type: 'string'}, input: {type: 'string'}
}
for (const {inputSchema} of tools) {
  for (const [name, spec] of Object.entries(inputSchema.properties)) {
    options[name] = {type: spec.type === 'boolean' ? 'boolean' : 'string'}
  }
}

function help(tool) {
  const lines = ['Invaria ' + pkg.version + ' · 全仓架构索引与治理',
    'invaria <command> [--root DIR] [--input JSON|-] [--pretty] [--describe]', '']
  for (const t of tool ? [tool] : tools) {
    const args = t.positionals.map(key => key === 'ranges' ? 'RANGE...' : key === 'names' ? 'NAME...' :
      t.inputSchema.required.includes(key) ? key.toUpperCase() : '[' + key + ']')
    lines.push('  ' + [t.name, ...args].join(' ').padEnd(24) + t.description)
    if (tool) for (const [key, field] of Object.entries(t.inputSchema.properties)) {
      if (t.positionals.includes(key)) continue
      const type = field.type === 'boolean' ? '' : field.type === 'integer' ?
        ' ' + field.minimum + '..' + field.maximum : ' ' + field.type.toUpperCase()
      const required = t.inputSchema.required.includes(key) ? '必填 ' : ''
      lines.push('    ' + ('--' + key + type).padEnd(22) + required + (field.description ?? ''))
    }
  }
  lines.push('', 'invaria guide L2 --pretty', 'invaria search "stock.set" --root examples/market --context 2',
    'invaria sync --root DIR --policy /trusted/policy.json',
    '', '默认全仓，--ref 指定本地提交。用 --view 固定只读视图。显式 --src 保留选区取证。',
    'check / pr 退出码 0 通过、1 违规、2 错误、3 未知。其他命令成功不代表合规。')
  return lines.join('\n') + '\n'
}

async function input(raw) {
  if (raw === undefined) return {}
  if (raw === '-') {
    const chunks = []
    let size = 0
    for await (const chunk of process.stdin) {
      size += chunk.length
      ensure(size <= 512 * 1024, 'INVALID_INPUT', 'Input exceeds 512 KiB')
      chunks.push(chunk)
    }
    raw = new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks))
  }
  const data = strictJSON(raw)
  ensure(isObject(data), 'INVALID_INPUT', 'Expected a JSON argument object')
  return data
}

async function main() {
  const {values, positionals, tokens} = parseArgs({options, allowPositionals: true, tokens: true})
  const seen = new Set()
  for (const {kind, name} of tokens) {
    if (kind !== 'option') continue
    ensure(!seen.has(name), 'INVALID_INPUT', 'Duplicate option --' + name)
    seen.add(name)
  }
  const {help: usage, version, root = process.cwd(), input: raw, describe, pretty, json, ...flags} = values
  const send = data => process.stdout.write(JSON.stringify(data, null, pretty ? 2 : 0) + '\n')
  if (version) return process.stdout.write(pkg.version + '\n')
  const wantHelp = positionals[0] === 'help'
  if (wantHelp) positionals.shift()
  const name = positionals.shift()
  const subcommand = name==='claim' || name==='policy' || name==='task' && tools.some(t=>t.name==='task '+positionals[0])
  const tool = name ? lookup(subcommand ? name+' '+positionals.shift() : name,tools) : null
  if (describe) return send(tool ?? tools)
  if (!tool || usage || wantHelp) return process.stdout.write(help(tool))
  ensure(root, 'INVALID_INPUT', 'Expected --root directory')
  const args = await input(raw)
  for (const key of ['state','policy','key','out','bundle','digest','against']) ensure(!Object.hasOwn(args,key),'INVALID_INPUT','Supply --'+key+' on the command line')
  function set(key, value) {
    ensure(key && Object.hasOwn(tool.inputSchema.properties, key), 'INVALID_INPUT', 'Unexpected argument ' + (key ?? value))
    ensure(!Object.hasOwn(args, key), 'INVALID_INPUT', 'Duplicate argument ' + key)
    const {type} = tool.inputSchema.properties[key]
    if (type === 'integer' && /^\d+$/.test(value)) value = Number(value)
    if (type === 'array' && typeof value === 'string') value = strictJSON(value)
    args[key] = value
  }
  for (const [key, value] of Object.entries(flags)) set(key, value)
  if (['context','find'].includes(tool.name) && positionals.length) set(tool.positionals[0],positionals)
  else positionals.forEach((value, i) => set(tool.positionals[i], value))
  if (typeof args.layer === 'string') args.layer = args.layer.toUpperCase()
  const result = await execute(tool,args,path.resolve(root))
  if (tool.name==='watch') {
    ensure(!pretty,'INVALID_INPUT','watch emits newline-delimited JSON')
    for await (const row of result) {
      if (!process.stdout.write(JSON.stringify(row)+'\n')) await once(process.stdout,'drain')
    }
    return
  }
  if (tool.name === 'check' || tool.name === 'pr') process.exitCode = {TRUE:0,FALSE:1,UNKNOWN:3}[result.truth]
  if (typeof result === 'string') process.stdout.write(result)
  else send(result)
}

main().catch(error => {
  process.stderr.write(JSON.stringify(failure(error)) + '\n')
  process.exitCode = ['STALE_SNAPSHOT', 'INVALID_CITATION'].includes(error.code) ? 1 : 2
})
