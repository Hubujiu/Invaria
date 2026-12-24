#!/usr/bin/env node
import path from 'node:path'
import { parseArgs } from 'node:util'
import pkg from '../package.json' with {type: 'json'}
import { tools, invoke, lookup } from './tools.mjs'
import { ensure, failure, isObject, strictJSON } from './util.mjs'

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
  const lines = ['Invaria ' + pkg.version + ' · AI 读码工具',
    'invaria <command> [--root DIR] [--input JSON|-] [--pretty] [--describe]', '']
  for (const t of tool ? [tool] : tools) {
    const args = t.positionals.map(key => key === 'ranges' ? 'RANGE...' :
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
    '', '默认输出 JSON。--src 默认 src，--ref 指定本地提交，--snapshot 防止混用版本。',
    '分析由调用方完成。退出码 0 完成，1 快照或引用不符，2 参数或读取失败。')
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
  const command = process.argv[2]
  if (command && command !== 'help' && !command.startsWith('-')) lookup(command)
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
  const tool = positionals.length ? lookup(positionals.shift()) : null
  if (describe) return send(tool ?? tools)
  if (!tool || usage || wantHelp) return process.stdout.write(help(tool))
  ensure(root, 'INVALID_INPUT', 'Expected --root directory')
  const args = await input(raw)
  function set(key, value) {
    ensure(key && Object.hasOwn(tool.inputSchema.properties, key), 'INVALID_INPUT', 'Unexpected argument ' + (key ?? value))
    ensure(!Object.hasOwn(args, key), 'INVALID_INPUT', 'Duplicate argument ' + key)
    const {type} = tool.inputSchema.properties[key]
    if (type === 'integer' && /^\d+$/.test(value)) value = Number(value)
    if (type === 'array' && typeof value === 'string') value = strictJSON(value)
    args[key] = value
  }
  for (const [key, value] of Object.entries(flags)) set(key, value)
  if (tool.name === 'context' && positionals.length) set('ranges', positionals)
  else positionals.forEach((value, i) => set(tool.positionals[i], value))
  if (typeof args.layer === 'string') args.layer = args.layer.toUpperCase()
  send(invoke(tool.name, args, path.resolve(root)))
}

main().catch(error => {
  process.stderr.write(JSON.stringify(failure(error)) + '\n')
  process.exitCode = ['STALE_SNAPSHOT', 'INVALID_CITATION'].includes(error.code) ? 1 : 2
})
