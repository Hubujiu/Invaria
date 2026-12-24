import { createRequire } from 'node:module'
import { ensure, hash } from '../util.mjs'
import profile from './python.json' with {type:'json'}

const require = createRequire(import.meta.url)
const digest = value => hash(JSON.stringify(value), 'base64url')
let ready

async function makeParser(dependency) {
  const name = '@vscode/tree-sitter-wasm'
  const {Parser, Language} = dependency(name)
  await Parser.init()
  const wasm = require.resolve(name+'/wasm/tree-sitter-python.wasm')
  return new Parser().setLanguage(await Language.load(wasm))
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

function skeleton(tree, text) {
  const cursor = tree.walk()
  const tokens = [], symbols = [], anchors = [], headers = new Map()
  const imports = []
  function walk(scope, depth, prefix = null) {
    ensure(depth <= 256, 'PARSE_DEPTH', 'Index depth exceeded')
    const type = cursor.nodeType
    if (type === 'comment' && !/^(?:\/\/[#!/]|\/\*!)|@[\w-]+|coding[=:]|type:|noqa|pragma|#__PURE__/i.test(cursor.nodeText)) return
    const header = headers.get(cursor.nodeId)
    if (header) header.signature = digest([header.prefix,tokens.slice(header.mark)])
    const mark = tokens.length
    tokens.push(cursor.nodeTypeId)
    const role = Object.hasOwn(profile.anchors,type) && profile.anchors[type]
    if (role) anchors.push([role,...span(cursor)])
    if (role === 'import') {
      const node = cursor.currentNode
      const requests = type === 'import_statement' ? node.childrenForFieldName('name')
        : [node.childForFieldName('module_name')]
      for (const part of requests) {
        const name = part?.type === 'aliased_import' ? part.childForFieldName('name') : part
        imports.push({kind:'import',request:name?.text ?? null,span:span(node),digest:hash(text.slice(node.startIndex,node.endIndex)),
          ...(type === 'import_from_statement' && {fromList:true})})
      }
    }
    if (role === 'call') {
      const node = cursor.currentNode, fn = node.childForFieldName('function')?.text
      if (fn === '__import__' || fn === 'importlib.import_module') {
        imports.push({kind:'import',request:null,span:span(node),digest:hash(text.slice(node.startIndex,node.endIndex))})
      }
    }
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
        const end = lastToken(node)
        symbol = {name:name.text,kind,owner,span:span(node,end),nameSpan:span(name),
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
      tokens.push(text.slice(cursor.startIndex,cursor.endIndex).replaceAll('\r\n','\n'))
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
    return {syntax:digest(tokens),symbols,anchors,imports}
  } finally { cursor.delete() }
}

export async function python(source,dependency) {
  ready ??= makeParser(dependency)
  const tree = (await ready).parse(source.replace(/\r(?!\n)/g, '\n'))
  try {
    if (tree.rootNode.hasError) return {issue:'syntax'}
    if (tree.rootNode.descendantCount > 100000) return {issue:'size'}
    return skeleton(tree, source)
  } finally { tree.delete() }
}
