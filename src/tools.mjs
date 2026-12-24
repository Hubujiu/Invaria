import { snapshot } from './snapshot.mjs'
import { files, search, read, context, diff, verify } from './evidence.mjs'
import { ensure, isObject } from './util.mjs'
import { guide, layers, topics } from './guide.mjs'

const text = (maxLength = 2048) => ({type: 'string', minLength: 1, maxLength})
const integer = (minimum, maximum) => ({type: 'integer', minimum, maximum})
const bool = {type: 'boolean'}
const array = (items, minItems, maxItems) => ({type: 'array', items, minItems, maxItems})
const object = (properties, required = []) => ({type: 'object', properties, required, additionalProperties: false})
const layer = {...text(2), enum: Object.keys(layers)}
const scope = {
  src: {...text(8192), description: '以逗号分隔的相对路径，默认 src。单独传 . 选择项目根目录'},
  include: {...text(512), description: '只取匹配项目相对路径的 glob，如 **/*.py'},
  exclude: {...text(512), description: '排除匹配 glob 的文件，如 **/{tests,migrations}/**'},
  ref: {...text(256), description: '本地 Git 提交或引用，默认工作区'},
  snapshot: {...text(44), pattern: '^[a-zA-Z0-9+/]{43}=$', description: '要求与上次读取的快照一致'}
}
const listing = {...scope, path: {...text(), description: '在当前快照内按文件或目录筛选'},
  offset: integer(0, 67108864), limit: {...integer(1, 50), description: '每页条数，默认 10'}}
const claim = object({layer, text: text(4096), evidence: array(text(2080), 1, 20)}, ['layer','text','evidence'])

// CLI discovery, argument validation and the read-only MCP adapter share this small contract.
export const tools = [
  ['guide', '获取 AI 的三层分析指引和报告示例', ['layer'], object({layer:{...text(16),enum:[...Object.keys(layers),...Object.keys(topics)]}}), guide],
  ['files', '列出范围、快照和文件大小，--hashes 附文件摘要', [],
    object({...listing, hashes: bool}), files],
  ['search', '逐行查找字面量，--context 取前后行，--locations 只取位置', ['query'],
    object({...listing, query: text(256), context: integer(0, 8), locations: bool,
      sensitive: {...bool, description: '区分大小写，默认忽略'}}, ['query']), search],
  ['read', '按行读一段源码，默认 30 行，返回 cite 和下一行位置', ['file','line'],
    object({...scope, file: text(), line: integer(1, 12582912), lines: integer(1, 120),
      column: {...integer(1, 12582912), description: '从指定列开始截取单行，适用于长行'}}, ['file']), read],
  ['context', '批量读取 file:行、file:首行-末行 或 file:行:首列-末列，最多 240 行、32 KiB', ['ranges'],
    object({...scope, ranges: array(text(2080), 1, 20)}, ['ranges']), context],
  ['diff', '比较基准提交与工作区或 --ref，每个文件给出覆盖变化的前后行段', ['base'],
    object({...listing, base: text(256)}, ['base']), diff],
  ['verify', '用 --input - 核对 AI 报告的快照和行号，--show 展开引文。语义由读者复核', [],
    object({...scope, question: text(4096), claims: array(claim, 0, 64), unknowns: array(text(), 0, 64), show: bool},
      ['snapshot','question','claims','unknowns']), verify]
].map(([name, description, positionals, inputSchema, execute]) =>
  ({name, description, positionals, inputSchema, execute}))

export function lookup(name, available = tools) {
  const tool = available.find(tool => tool.name === name)
  ensure(tool, 'UNKNOWN_COMMAND', '未提供命令 ' + name + '。请用 guide 查看 AI 读码流程，diff 比对版本。')
  return tool
}

export function validate(value, spec, field) {
  const check = (ok, detail) => ensure(ok, 'INVALID_INPUT', field + ' ' + detail)
  if (spec.oneOf) {
    const match = spec.oneOf.find(s=>s.properties.schema.minimum===value?.schema)
    check(match,'requires a supported schema version')
    return validate(value,match,field)
  }
  switch (spec.type) {
    case 'object':
      check(isObject(value), 'must be an object')
      for (const key of spec.required) check(Object.hasOwn(value, key), 'requires ' + key)
      for (const [key, child] of Object.entries(value)) {
        check(Object.hasOwn(spec.properties, key), 'has unknown field ' + key)
        validate(child, spec.properties[key], field + '.' + key)
      }
      break
    case 'array':
      check(Array.isArray(value) && value.length >= spec.minItems && value.length <= spec.maxItems,
        'expects ' + spec.minItems + '..' + spec.maxItems + ' items')
      value.forEach((child, i) => validate(child, spec.items, field + '[' + i + ']'))
      break
    case 'string':
      check(typeof value === 'string' && value.trim() && value.length <= spec.maxLength && !value.includes('\0'),
        'expects nonempty text up to ' + spec.maxLength + ' characters')
      if (spec.enum) check(spec.enum.includes(value), 'expects ' + spec.enum.join(', '))
      if (spec.pattern) check(new RegExp(spec.pattern).test(value), 'expects a snapshot SHA-256')
      break
    case 'integer':
      check(Number.isSafeInteger(value) && value >= spec.minimum && value <= spec.maximum,
        'expects an integer in ' + spec.minimum + '..' + spec.maximum)
      break
    case 'boolean':
      check(typeof value === 'boolean', 'expects a boolean')
  }
}

export function invoke(name, args = {}, root = process.cwd()) {
  const tool = lookup(name)
  validate(args, tool.inputSchema, name)
  if (name === 'guide') return guide(args)
  const view = snapshot(root, args, name === 'diff')
  const result = name === 'diff'
    ? diff(snapshot(root, {...args, ref: args.base, snapshot: undefined}, true), view, args)
    : tool.execute(view, args)
  return {...view.meta, ...result}
}
