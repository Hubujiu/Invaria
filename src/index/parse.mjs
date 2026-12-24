import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { ensure, hash } from '../util.mjs'
import typescript from './typescript.json' with {type:'json'}
import python from './python.json' with {type:'json'}
import pkg from './package.json' with {type:'json'}

const require = createRequire(import.meta.url)
const parsers = new Map()
let ready
const digest = value => hash(JSON.stringify(value), 'base64url')
export const format = digest([hash(readFileSync(import.meta.filename)),pkg.dependencies,typescript,python])

async function parser(language) {
  if (!parsers.has(language)) {
    const name = '@vscode/tree-sitter-wasm'
    let binding
    try { binding = require(name) }
    catch { ensure(false, 'PARSER_UNAVAILABLE', 'Run npm ci --prefix src/index --ignore-scripts') }
    ensure(require(name+'/package.json').version === pkg.dependencies[name], 'PARSER_UNAVAILABLE', 'Use the locked parser version')
    const {Parser, Language} = binding
    ready ??= Parser.init()
    const wasm = require.resolve(name + '/wasm/tree-sitter-' + language + '.wasm')
    parsers.set(language, ready.then(async () => new Parser().setLanguage(await Language.load(wasm))))
  }
  return parsers.get(language)
}

// The WASM binding uses UTF-16 offsets. Positions are one-based, end exclusive.
function span(node, end = node) {
  const a = node.startPosition, b = end.endPosition
  return [a.row + 1, a.column + 1, b.row + 1, b.column + 1]
}

// A Python block can end in comment siblings outside the last statement.
function lastToken(node) {
  while (node.lastChild) {
    node = node.lastChild
    while (node.type === 'comment' && node.previousSibling) node = node.previousSibling
  }
  return node
}

// Map only the selected boundaries, in a single pass over the original UTF-8.
function byteOffsets(symbols, source) {
  const offsets = new Map()
  let lo = 0, bytes = 0
  for (const hi of symbols.flatMap(s=>[s.from,s.body ?? s.to,s.to]).sort((a,b)=>a-b)) {
    bytes += Buffer.byteLength(source.slice(lo,hi))
    offsets.set(hi,bytes)
    lo = hi
  }
  for (const s of symbols) {
    s.bytes = [offsets.get(s.from),offsets.get(s.body) ?? null,offsets.get(s.to)]
    delete s.body
    delete s.from
    delete s.to
  }
}

function skeleton(tree, profile, file, text) {
  const cursor = tree.walk()
  const tokens = [], symbols = [], anchors = [], headers = new Map()
  let previous, last = 0
  function walk(scope, depth, prefix = null) {
    if (depth > 256) throw new RangeError('Index depth exceeded')
    const type = cursor.nodeType
    if (type === 'comment' && !/^(?:\/\/[#!/]|\/\*!)|@[\w-]+|coding[=:]|type:|noqa|pragma|#__PURE__/i.test(cursor.nodeText)) return
    const header = headers.get(cursor.nodeId)
    if (header) header.signature = digest([header.prefix,tokens.slice(header.mark)])
    const mark = tokens.length
    tokens.push(cursor.nodeTypeId)
    const role = Object.hasOwn(profile.anchors,type) && profile.anchors[type]
    if (role) anchors.push([role,...span(cursor)])
    const def = Object.hasOwn(profile.symbols,type) && profile.symbols[type]
    let symbol
    if (def) {
      const node = cursor.currentNode, name = node.childForFieldName(def[1])
      const value = node.childForFieldName(profile.value)
      const fn = profile.functions.includes(value?.type)
      const kind = fn ? 'function' : def[0]
      const bases = node.childForFieldName('superclasses')
      if (bases) anchors.push(['extends',...span(bases)])
      if (name && /^(?:identifier|type_identifier|property_identifier|private_property_identifier)$/.test(name.type)
          && !(kind === 'binding' && scope?.kind === 'function')) {
        const owner = scope ? [...scope.owner, scope.name] : []
        const body = (fn ? value : node).childForFieldName('body')
        const id = digest([file,owner,name.text,kind])
        const end = lastToken(node)
        symbol = {id,name:name.text,kind,owner,span:span(node,end),nameSpan:span(name),
          from:node.startIndex,to:end.endIndex,mark,prefix}
        if (body) {
          headers.set(body.id, symbol)
          symbol.body = body.startIndex
        }
        symbols.push(symbol)
      }
    }
    if (cursor.gotoFirstChild()) {
      const wrap = profile.wrappers.includes(type)
      // Share the modifiers, never the preceding initializer in "export const a=..., b=...".
      let modifiers, decorator
      do {
        const child = cursor.nodeType
        const declaration = Object.hasOwn(profile.symbols,child) || profile.wrappers.includes(child)
        if (wrap && declaration) modifiers ??= [prefix,tokens.slice(mark)]
        const local = declaration && decorator !== undefined ? tokens.slice(decorator) : null
        if (child === 'decorator') decorator ??= tokens.length
        else if (child !== 'comment') decorator = undefined
        walk(symbol ?? scope,depth + 1,modifiers ?? local)
      } while (cursor.gotoNextSibling())
      cursor.gotoParent()
    } else if (depth) {
      // Some TS trees omit a line terminator embedded in a comment after "return".
      if (profile.restricted?.includes(previous) && ![';','}'].includes(type) &&
          /[\r\n\u2028\u2029]/.test(text.slice(last,cursor.startIndex))) tokens.push('\n')
      tokens.push(text.slice(cursor.startIndex,cursor.endIndex).replaceAll('\r\n','\n'))
      previous = type
      last = cursor.endIndex
    }
    tokens.push(null)
    if (symbol) {
      symbol.syntax = digest([prefix,tokens.slice(mark)])
      symbol.signature ??= symbol.syntax
      delete symbol.mark
      delete symbol.prefix
    }
  }
  try {
    walk(null, 0)
    return {syntax:digest(tokens),symbols,anchors}
  } finally { cursor.delete() }
}

export async function parse(file, entry) {
  const gap = issue => ({issue,syntax:entry.sha,symbols:[],anchors:[]})
  if (entry.text === null) return gap('binary')
  const lang = file.endsWith('.ts') ? 'typescript' : file.endsWith('.py') ? 'python' : null
  if (!lang) return gap('unsupported')
  if (entry.bytes > 1024 * 1024) return gap('size')
  const text = entry.text.replace(/\r(?!\n)/g, '\n')
  const tree = (await parser(lang)).parse(text)
  try {
    if (tree.rootNode.hasError) return gap('syntax')
    if (tree.rootNode.descendantCount > 100000) return gap('size')
    const result = skeleton(tree, lang === 'python' ? python : typescript, file, text)
    // Only overloads need a discriminator. Repeated identical headers remain ambiguous.
    for (const group of Map.groupBy(result.symbols,s=>s.id).values()) {
      if (group.length > 1) for (const s of group) s.id = digest([s.id,s.signature])
    }
    byteOffsets(result.symbols,entry.text)
    return result
  } catch (error) {
    if (error instanceof RangeError) return gap('depth')
    throw error
  } finally { tree.delete() }
}
