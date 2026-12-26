import { readFileSync } from 'node:fs'
import { extname } from 'node:path'
import { createRequire } from 'node:module'
import { ensure, hash } from '../util.mjs'
import { javascript } from '../languages/javascript.mjs'
import { python } from '../languages/python.mjs'
import pkg from '../../package.json' with {type:'json'}

const require = createRequire(import.meta.url)
// A CLI-only release does not change stored syntax. Changes to any parser,
// dependency version or resolver still require an explicit migration.
export const format = hash(JSON.stringify([2, pkg.dependencies,
  ...['./parse.mjs','../languages/python.mjs','../languages/python.json','../languages/javascript.mjs','./resolve.mjs']
    .map(file => hash(readFileSync(new URL(file, import.meta.url))))]))

export function language(file) {
  const suffix = extname(file)
  if (suffix === '.py') return 'py'
  if (/^\.(?:[cm]?ts|tsx)$/.test(suffix)) return 'ts'
  if (/^\.(?:[cm]?js|jsx)$/.test(suffix)) return 'js'
  return null
}

const modules = {
  '@babel/parser': () => [require('@babel/parser/package.json'), require('@babel/parser')],
  '@vscode/tree-sitter-wasm': () => [require('@vscode/tree-sitter-wasm/package.json'), require('@vscode/tree-sitter-wasm')]
}
function dependency(name) {
  try {
    const [info,binding] = modules[name]()
    if (info.version === pkg.dependencies[name]) return binding
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error
  }
  ensure(false, 'PARSER_UNAVAILABLE', 'Install locked runtime dependencies with npm ci --ignore-scripts')
}

// UTF-16 and UTF-8 offsets differ. Convert only selected offsets, once in source order.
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

export async function parse(file, entry) {
  const gap = issue => ({issue,syntax:entry.sha,symbols:[],anchors:[],imports:[]})
  const lang = language(file)
  if (entry.issue) return gap(entry.issue)
  if (entry.text === null) return gap('binary')
  if (!lang) return gap('unsupported')
  if (entry.bytes > 1024 * 1024) return gap('size')
  let result
  try {
    result = lang === 'py' ? await python(entry.text,dependency) : javascript(entry.text,file,lang,dependency)
  } catch (error) {
    if (error.code === 'PARSE_DEPTH') return gap('depth')
    if (error.code === 'BABEL_PARSER_SYNTAX_ERROR') return gap('syntax')
    throw error
  }
  if (result.issue) return gap(result.issue)
  for (const s of result.symbols) s.id = 's_'+hash(JSON.stringify([file,s.owner,s.name,s.kind]),'base64url')
  for (const group of Map.groupBy(result.symbols,s=>s.id).values()) {
    if (group.length > 1) for (const s of group) s.id = 's_'+hash(JSON.stringify([s.id,s.signature]),'base64url')
  }
  byteOffsets(result.symbols,entry.text)
  return result
}
